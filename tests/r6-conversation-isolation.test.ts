import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { NewTurn } from "../src/store.js";
import type { CacheDiagnosis, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Sixth review, H4: a turn is compared only with a proven ancestor in the same conversation. A
 * compaction's predecessor is not an ancestor (its history was rewritten), so it is linked only by
 * a conversation identity. Without one, a continuation from another conversation that shares the
 * system prompt and tools gets no reliable comparison and no loss, never A's history.
 * Seventh review, H4: a client prompt_cache_key is no such identity (one key can serve many
 * conversations), so the same holds under a shared key; see r7-conversation-identity.test.ts.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function newStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}

let clock = 1_767_000_000_000;
function record(store: KvStore, provider: ProviderKind, model: string, body: unknown, usage: TokenUsage): TurnRecord {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const fp = extractConversationFingerprint(provider, raw);
  clock += 15_000;
  const at = clock;
  const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
    diagnoseCacheBreak({ provider, prevTurn: prev, currBody: raw, currModel: model, currTimestampMs: at + 200, currRequestStartMs: at, currUsage: usage });
  return store.recordTurnAtomic(
    "s",
    provider,
    fp,
    (prev, turnIndex): NewTurn => ({
      sessionId: "s", turnIndex, timestampMs: at + 200, requestStartedMs: at, provider, endpoint: "/v1/messages",
      model, statusCode: 200, latencyMs: 200, healed: false, healChanges: [], usage,
      diagnosis: diagnose(prev), rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: at, diagnose }
  );
}

const claude = "claude-sonnet-4-5";
const system = [{ type: "text", text: "You are Claude Code, an interactive CLI coding agent.", cache_control: { type: "ephemeral" } }];
const tools = [{ name: "Bash", description: "Run a shell command.", input_schema: { type: "object" } }];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests again.` }));
const CC_SUMMARY =
  "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: " +
  "a per-event lock now serializes the webhook deliveries.";
const longUsage: TokenUsage = { inputTokens: 100, cacheReadTokens: 120_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 122_000 };
const partialUsage: TokenUsage = { inputTokens: 800, cacheReadTokens: 45_000, cacheWriteTokens: 37_000, outputTokens: 50, totalPromptTokens: 82_800 };
const servedUsage: TokenUsage = { inputTokens: 160, cacheReadTokens: 78_000, cacheWriteTokens: 4_640, outputTokens: 50, totalPromptTokens: 82_800 };

describe("H4: no key, no link between a continuation and another conversation", () => {
  it("a partly served continuation from conversation B acquires no loss against conversation A", () => {
    const store = newStore();
    record(store, "anthropic", claude, { model: claude, system, tools, messages: history(20) }, longUsage);
    const b = record(store, "anthropic", claude, { model: claude, system, tools, messages: [{ role: "user", content: CC_SUMMARY }] }, partialUsage);
    expect(b.diagnosis.prevTurnIndex).toBeNull();
    expect(b.diagnosis.kind).toBe("FIRST_TURN");
    expect(b.diagnosis.wastedTokens).toBe(0);
    expect(store.getSessionSummary("s")!.totalWastedTokens).toBe(0);
    const fp = extractConversationFingerprint("anthropic", Buffer.from(b.rawRequestBody, "utf8"));
    expect(store.selectBaseline("s", "anthropic", fp).compactionCandidate).toBeNull();
  });

  it("a fully served continuation from conversation B is no confirmed compaction of A", () => {
    const store = newStore();
    record(store, "anthropic", claude, { model: claude, system, tools, messages: history(20) }, longUsage);
    const b = record(store, "anthropic", claude, { model: claude, system, tools, messages: [{ role: "user", content: CC_SUMMARY }] }, servedUsage);
    expect(b.diagnosis.kind).not.toBe("COMPACTED");
    expect(b.diagnosis.prevTurnIndex).toBeNull();
    expect(store.getSessionSummary("s")!.compactionCount).toBe(0);
  });

  it("a multi-message request with no proven parent gets no reliable comparison, never one by system prompt", () => {
    const store = newStore();
    record(store, "anthropic", claude, { model: claude, system, tools, messages: history(20) }, longUsage);
    const b = record(
      store, "anthropic", claude,
      { model: claude, system, tools, messages: [{ role: "user", content: CC_SUMMARY }, { role: "user", content: "Add a regression test." }] },
      partialUsage
    );
    expect(b.diagnosis.prevTurnIndex).toBeNull();
    expect(b.diagnosis.wastedTokens).toBe(0);
    expect(b.diagnosis.baselineUnreliable).toBe(true);
    expect(b.diagnosis.summary).toMatch(/No reliable comparison/);
    expect(store.getSessionSummary("s")!.totalWastedTokens).toBe(0);
  });
});

describe("H4: a shared client cache key links no compaction to a predecessor", () => {
  const gpt = "gpt-5.4";
  const sys = { role: "system", content: "You are Codex, a coding agent. " + "x".repeat(150_000) };
  const chat = (key: string, msgs: unknown[]) => ({ model: gpt, prompt_cache_key: key, messages: [sys, ...msgs] });
  const summary = { role: "user", content: "Another language model started to solve this problem and produced a summary of its thinking process: done." };
  const longGpt: TokenUsage = { inputTokens: 2_000, cacheReadTokens: 120_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 122_000 };
  const partialGpt: TokenUsage = { inputTokens: 37_800, cacheReadTokens: 45_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 82_800 };

  it("same key: no comparison and no counted loss, only a note naming the possible predecessor", () => {
    // Seventh review, H4 (Astra's table): this fixture used to count 37,800 tokens against turn A.
    // Nothing shows the summary is A's: the key routes a cache and may serve another conversation.
    const store = newStore();
    const a = record(store, "openai", gpt, chat("conv-1", history(20)), longGpt);
    const b = record(store, "openai", gpt, chat("conv-1", [summary]), partialGpt);
    expect(b.diagnosis.prevTurnIndex).toBeNull();
    expect(b.diagnosis.kind).toBe("FIRST_TURN");
    expect(b.diagnosis.wastedTokens).toBe(0);
    expect(b.diagnosis.compaction?.evidenceGaps).toEqual(["baseline_not_proven"]);
    expect(b.diagnosis.compaction?.predecessorTurnIndex).toBe(a.turnIndex);
    expect(store.getSessionSummary("s")!.totalWastedTokens).toBe(0);
  });

  it("another key: no comparison, no loss", () => {
    const store = newStore();
    record(store, "openai", gpt, chat("conv-1", history(20)), longGpt);
    const b = record(store, "openai", gpt, chat("conv-2", [summary]), partialGpt);
    expect(b.diagnosis.prevTurnIndex).toBeNull();
    expect(b.diagnosis.wastedTokens).toBe(0);
  });
});
