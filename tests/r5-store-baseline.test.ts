import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { NewTurn } from "../src/store.js";
import type { CacheDiagnosis, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";
import { SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";

/**
 * Fifth review, F01/F06/D01: the store keeps a compaction comparison whenever the request is an
 * agent's continuation of that conversation (a loss it explains or not stays visible), builds the
 * recorded turn exactly once, and the public baseline helper agrees with atomic recording.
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

let clock = 1_766_000_000_000;
interface Rec {
  store: KvStore;
  provider: ProviderKind;
  model: string;
  body: unknown;
  usage: TokenUsage;
  /** Pass a pure judge to recordTurnAtomic. */
  judge?: boolean;
  calls?: { build: number; diagnose: number };
}
function record(r: Rec): TurnRecord {
  const raw = Buffer.from(JSON.stringify(r.body), "utf8");
  const fp = extractConversationFingerprint(r.provider, raw);
  clock += 15_000;
  const at = clock;
  const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
    diagnoseCacheBreak({ provider: r.provider, prevTurn: prev, currBody: raw, currModel: r.model, currTimestampMs: at + 200, currRequestStartMs: at, currUsage: r.usage });
  return r.store.recordTurnAtomic(
    "s",
    r.provider,
    fp,
    (prev, turnIndex): NewTurn => {
      if (r.calls) r.calls.build++;
      return {
        sessionId: "s", turnIndex, timestampMs: at + 200, requestStartedMs: at, provider: r.provider, endpoint: "/v1/messages",
        model: r.model, statusCode: 200, latencyMs: 200, healed: false, healChanges: [], usage: r.usage,
        diagnosis: diagnose(prev), rawRequestBody: raw.toString("utf8"),
      };
    },
    {
      requestStartedMs: at,
      ...(r.judge
        ? {
            diagnose: (prev: TurnRecord | null) => {
              if (r.calls) r.calls.diagnose++;
              return diagnose(prev);
            },
          }
        : {}),
    }
  );
}

const claude = "claude-sonnet-4-5";
/**
 * The conversation identity: Claude Code's session, the only link from a rewritten history to its
 * conversation. Seventh review, H4: these fixtures sent prompt_cache_key "conv-1", which routes a
 * cache and links nothing.
 */
const KEYED = { metadata: claudeCodeMetadata(SESSION_A) };
const system = [{ type: "text", text: "You are Claude Code, an interactive CLI coding agent.", cache_control: { type: "ephemeral" } }];
const bigTools = [{ name: "bash_exec", description: "Execute a shell command. " + "x".repeat(150_000), input_schema: { type: "object" } }];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests again.` }));
const CC_SUMMARY =
  "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: " +
  "a per-event lock now serializes the webhook deliveries. " + "y".repeat(600);
const longUsage: TokenUsage = { inputTokens: 100, cacheReadTokens: 120_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 122_000 };
const partialUsage: TokenUsage = { inputTokens: 800, cacheReadTokens: 45_000, cacheWriteTokens: 37_000, outputTokens: 50, totalPromptTokens: 82_800 };

for (const judge of [false, true]) {
  // Without a pure judge the store offers no compaction comparison (S02, round 6): see r6-builder-baseline.
  if (judge) describe(`F01 (with a pure judge): a genuine continuation with a partial prefix read keeps its comparison`, () => {
    it("compared with the long predecessor as a possible compaction of it, its loss not measured (never a $0 warm-up)", () => {
      const store = newStore();
      const t1 = record({ store, provider: "anthropic", model: claude, body: { ...KEYED, model: claude, system, tools: bigTools, messages: history(20) }, usage: longUsage, judge });
      const calls = { build: 0, diagnose: 0 };
      const t2 = record({
        store, provider: "anthropic", model: claude, judge, calls,
        body: { ...KEYED, model: claude, system, tools: bigTools, messages: [{ role: "user", content: CC_SUMMARY }] },
        usage: partialUsage,
      });
      expect(calls.build).toBe(1);
      expect(t2.diagnosis.kind).not.toBe("FIRST_TURN");
      expect(t2.diagnosis.kind).not.toBe("COMPACTED");
      expect(t2.diagnosis.prevTurnIndex).toBe(t1.turnIndex);
      // kvdiff counts no miss on a compaction (owner decision, 2026-12-20): the loss is not measured.
      expect(t2.diagnosis.kind).toBe("NONE");
      expect(t2.diagnosis.wastedTokens).toBe(0);
      expect(t2.diagnosis.wastedUsd).toBeNull();
      expect(t2.diagnosis.compaction?.confidence).toBe("possible");
      expect(t2.diagnosis.compaction?.evidenceGaps).toEqual([]);
      expect(t2.diagnosis.summary).toMatch(/Possible context compaction/);
      const s = store.getSessionSummary("s")!;
      expect(s.totalWastedTokens).toBe(0);
      expect(s.breakCount).toBe(0);
      expect(s.compactionCount).toBe(0);
      expect(s.wasteUnknownTurnCount).toBeGreaterThanOrEqual(1);
      expect(store.getLiveSessionSummary("s")).toEqual(s);
      const reopened = store.getSessionTurns("s")[1];
      expect(reopened.diagnosis.wastedUsd).toBeNull();
    });
  });

  describe(`F06 (${judge ? "with" : "without"} a pure judge): the turn builder runs exactly once`, () => {
    it("when the provisional comparison is rejected (an unrelated single-message opener)", () => {
      const store = newStore();
      const ctools = [{ name: "Bash", description: "Run a shell command.", input_schema: { type: "object" } }];
      record({ store, provider: "anthropic", model: claude, judge, body: { ...KEYED, model: claude, system, tools: ctools, messages: history(19) }, usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 59_900, outputTokens: 50, totalPromptTokens: 60_000 } });
      record({ store, provider: "anthropic", model: claude, judge, body: { ...KEYED, model: claude, system, tools: ctools, messages: history(21) }, usage: { inputTokens: 100, cacheReadTokens: 59_900, cacheWriteTokens: 6_000, outputTokens: 50, totalPromptTokens: 66_000 } });
      const calls = { build: 0, diagnose: 0 };
      const t3 = record({
        store, provider: "anthropic", model: claude, judge, calls,
        body: { ...KEYED, model: claude, system, tools: ctools, messages: [{ role: "user", content: "Write a CSV parser in Rust." }] },
        usage: { inputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 },
      });
      expect(calls.build).toBe(1);
      if (judge) expect(calls.diagnose).toBe(1);
      expect(t3.diagnosis.kind).toBe("FIRST_TURN");
      expect(t3.diagnosis.wastedTokens).toBe(0);
      expect(store.getSessionSummary("s")!.totalWastedTokens).toBe(0);
    });
  });
}

describe("D01: the public baseline helper agrees with atomic recording", () => {
  const ctools = [{ name: "Bash", description: "Run a shell command.", input_schema: { type: "object" } }];
  it("an unrelated single-message opener gets no comparison from findBaselineTurn either", () => {
    const store = newStore();
    record({ store, provider: "anthropic", model: claude, body: { ...KEYED, model: claude, system, tools: ctools, messages: history(19) }, usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 59_900, outputTokens: 50, totalPromptTokens: 60_000 } });
    record({ store, provider: "anthropic", model: claude, body: { ...KEYED, model: claude, system, tools: ctools, messages: history(21) }, usage: { inputTokens: 100, cacheReadTokens: 59_900, cacheWriteTokens: 6_000, outputTokens: 50, totalPromptTokens: 66_000 } });
    const body = { ...KEYED, model: claude, system, tools: ctools, messages: [{ role: "user", content: "Write a CSV parser in Rust." }] };
    const raw = Buffer.from(JSON.stringify(body), "utf8");
    const fp = extractConversationFingerprint("anthropic", raw);
    const usage = { inputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 };
    const diagnose = (prev: TurnRecord | null) =>
      diagnoseCacheBreak({ provider: "anthropic", prevTurn: prev, currBody: raw, currModel: claude, currTimestampMs: clock + 1e6, currUsage: usage });
    expect(store.findBaselineTurn("s", "anthropic", fp)).toBeNull();
    expect(store.findBaselineTurn("s", "anthropic", fp, { diagnose })).toBeNull();
    // The provisional candidate stays visible, explicitly.
    expect(store.selectBaseline("s", "anthropic", fp).compactionCandidate).not.toBeNull();
  });

  it("a confirmed Claude Code compaction: the helper with a judge returns the predecessor atomic recording used", () => {
    const store = newStore();
    // R04: the kept part and the summary are large enough in bytes for the 2,348-token prompt.
    const summary = { role: "user", content: `${CC_SUMMARY} ${"z".repeat(1_000)}` };
    record({ store, provider: "anthropic", model: claude, body: { ...KEYED, model: claude, system, tools: ctools, messages: history(1) }, usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 2_000 } });
    const t2 = record({ store, provider: "anthropic", model: claude, body: { ...KEYED, model: claude, system, tools: ctools, messages: history(31) }, usage: { inputTokens: 100, cacheReadTokens: 60_000, cacheWriteTokens: 900, outputTokens: 50, totalPromptTokens: 61_000 } });
    const body = { ...KEYED, model: claude, system, tools: ctools, messages: [summary] };
    const raw = Buffer.from(JSON.stringify(body), "utf8");
    const fp = extractConversationFingerprint("anthropic", raw);
    const usage = { inputTokens: 100, cacheReadTokens: 2_048, cacheWriteTokens: 200, outputTokens: 200, totalPromptTokens: 2_348 };
    const diagnose = (prev: TurnRecord | null) =>
      diagnoseCacheBreak({ provider: "anthropic", prevTurn: prev, currBody: raw, currModel: claude, currTimestampMs: clock + 1e6, currUsage: usage });
    expect(diagnose(store.selectBaseline("s", "anthropic", fp).compactionCandidate).kind).toBe("COMPACTED");
    expect(store.findBaselineTurn("s", "anthropic", fp, { diagnose })?.id).toBe(t2.id);
    // Without a judge the helper returns the ordinary selection only.
    expect(store.findBaselineTurn("s", "anthropic", fp)).toBeNull();
  });

  it("a Codex compaction under a prompt_cache_key alone: the helper returns no comparison, judge or not (H4)", () => {
    // Seventh review, H4: this fixture (the same request, key and counts) used to return the
    // 31-item turn. A prompt_cache_key routes a cache; it does not identify a conversation.
    const KEYED = { prompt_cache_key: "conv-1" };
    const store = newStore();
    const model = "gpt-5.4";
    const instructions = "You are Codex, a coding agent running in a terminal.";
    const tools = [{ type: "function", name: "shell", parameters: { type: "object" } }];
    const task = { type: "message", role: "user", content: [{ type: "input_text", text: "Port the parser to streaming." }] };
    const work: unknown[] = [];
    for (let i = 0; i < 15; i++) {
      work.push({ type: "function_call", name: "shell", call_id: `c${i}`, arguments: `{"cmd":"rg parse ${i}"}` });
      work.push({ type: "function_call_output", call_id: `c${i}`, output: `src/parse.ts:${i}: fn parse()` });
    }
    const summary = { type: "message", role: "user", content: [{ type: "input_text", text: "Another language model started to solve this problem and produced a summary of its thinking process: tokenizer done." }] };
    record({ store, provider: "openai", model, body: { ...KEYED, model, instructions, tools, input: [task] }, usage: { inputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100, totalPromptTokens: 2_000 } });
    const t2 = record({ store, provider: "openai", model, body: { ...KEYED, model, instructions, tools, input: [task, ...work] }, usage: { inputTokens: 1_000, cacheReadTokens: 60_000, cacheWriteTokens: 0, outputTokens: 300, totalPromptTokens: 61_000 } });
    const body = { ...KEYED, model, instructions, tools, input: [summary] };
    const raw = Buffer.from(JSON.stringify(body), "utf8");
    const fp = extractConversationFingerprint("openai", raw);
    const usage = { inputTokens: 300, cacheReadTokens: 2_048, cacheWriteTokens: 0, outputTokens: 200, totalPromptTokens: 2_348 };
    const diagnose = (prev: TurnRecord | null) =>
      diagnoseCacheBreak({ provider: "openai", prevTurn: prev, currBody: raw, currModel: model, currTimestampMs: clock + 1e6, currUsage: usage });
    expect(store.findBaselineTurn("s", "openai", fp, { diagnose })).toBeNull();
    expect(store.findBaselineTurn("s", "openai", fp)).toBeNull();
    const sel = store.selectBaseline("s", "openai", fp);
    expect(sel.compactionCandidate).toBeNull();
    expect(sel.possiblePredecessor?.id).toBe(t2.id);
  });
});

describe("R10: an exhausted ancestor search is distinguishable from a truncated one", () => {
  const u = (t: string) => ({ role: "user", content: t });
  const a = (t: string) => ({ role: "assistant", content: t });
  const usage = { inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 100, outputTokens: 50, totalPromptTokens: 2_200 };
  function put(store: KvStore, messages: unknown[], startedAt: number): void {
    store.recordTurn({
      sessionId: "s", turnIndex: store.getNextTurnIndex("s"), timestampMs: startedAt + 100, requestStartedMs: startedAt,
      provider: "anthropic", endpoint: "/v1/messages", model: claude, statusCode: 200, latencyMs: 100, healed: false, healChanges: [], usage,
      diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 },
      rawRequestBody: JSON.stringify({ model: claude, system: "sys", messages }),
    });
  }
  const fpOf = (messages: unknown[]) =>
    extractConversationFingerprint("anthropic", Buffer.from(JSON.stringify({ model: claude, system: "sys", messages }), "utf8"));
  const target = [u("U"), a("A"), u("B"), a("C")];

  it("exactly 2,048 candidates: the search is complete and the oldest stronger ancestor wins", () => {
    const store = newStore();
    // The strong ancestor is the 2,048th (oldest) candidate; the newest is a helper, so every page is read.
    put(store, [u("U"), a("A"), u("B")], 1_000);
    put(store, [u("U")], 2_000);
    for (let i = 0; i < 2_046; i++) put(store, [u("U"), a(`helper ${i}`)], 3_000 + i);
    const sel = store.selectBaseline("s", "anthropic", fpOf(target), { startedAtMs: 1e9 });
    expect(sel.searchTruncated).toBe(false);
    expect(sel.turn?.baselineRelation).toBe("ancestor");
    expect(sel.turn?.turnIndex).toBe(1);
  });

  it("an unseen stronger ancestor behind the bound: no actionable inferred edit, and the truncation is reported", () => {
    const store = newStore();
    put(store, [u("U"), a("A"), u("B")], 1_000);
    for (let i = 0; i < 2_048; i++) put(store, [u("U"), a(`helper ${i}`)], 3_000 + i);
    put(store, [u("U")], 10_000);
    put(store, [u("U"), a("A"), u("X")], 10_001);
    const sel = store.selectBaseline("s", "anthropic", fpOf(target), { startedAtMs: 1e9 });
    expect(sel.searchTruncated).toBe(true);
    // Round 6: nothing read is a comparison, not even an "unproven" one.
    expect(sel.turn).toBeNull();
  });
});
