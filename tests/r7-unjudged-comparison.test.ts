import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { detectCompaction } from "../src/diff/compaction.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { CacheDiagnosis, TokenUsage, TurnRecord } from "../src/types.js";
import { SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";

/**
 * Seventh review, F01: recordTurnAtomic() judges a provisional compaction comparison with the
 * caller's pure diagnosis. A caller that passes none got the ordinary selection, and a request with
 * no other comparison was stored as a first turn with a measured $0 loss, although the store knew
 * the turn it may continue and could not look. The turn is now recorded as not compared, with that
 * turn named and its loss unknown. (The proxy always passes the diagnosis.)
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const claude = "claude-sonnet-4-5";
let clock = 1_767_400_000_000;
function record(store: KvStore, body: unknown, usage: TokenUsage, judge: boolean): TurnRecord {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  clock += 15_000;
  const at = clock;
  const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
    diagnoseCacheBreak({ provider: "anthropic", prevTurn: prev, currBody: raw, currModel: claude, currTimestampMs: at + 200, currRequestStartMs: at, currUsage: usage });
  return store.recordTurnAtomic(
    "s", "anthropic", extractConversationFingerprint("anthropic", raw),
    (prev, turnIndex): NewTurn => ({
      sessionId: "s", turnIndex, timestampMs: at + 200, requestStartedMs: at, provider: "anthropic", endpoint: "/v1/messages",
      model: claude, statusCode: 200, latencyMs: 200, healed: false, healChanges: [], usage,
      diagnosis: diagnose(prev), rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: at, ...(judge ? { diagnose } : {}) }
  );
}
function newStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}

const system = [{ type: "text", text: "You are Claude Code, an interactive CLI coding agent.", cache_control: { type: "ephemeral" } }];
const bigTools = [{ name: "bash_exec", description: "Execute a shell command. " + "x".repeat(150_000), input_schema: { type: "object" } }];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests again.` }));
const CC_SUMMARY =
  "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: " +
  "a per-event lock now serializes the webhook deliveries. " + "y".repeat(600);
const longUsage: TokenUsage = { inputTokens: 100, cacheReadTokens: 120_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 122_000 };
const partialUsage: TokenUsage = { inputTokens: 800, cacheReadTokens: 45_000, cacheWriteTokens: 37_000, outputTokens: 50, totalPromptTokens: 82_800 };
const body = (messages: unknown[], session = SESSION_A) => ({ metadata: claudeCodeMetadata(session), model: claude, system, tools: bigTools, messages });

describe("F01: a provisional comparison the store could not judge is recorded as not compared", () => {
  it("the continuation with a partial prefix loss: named predecessor, unknown loss, never a measured $0", () => {
    const store = newStore();
    const t1 = record(store, body(history(20)), longUsage, false);
    const t2 = record(store, body([{ role: "user", content: CC_SUMMARY }]), partialUsage, false);
    expect(t2.diagnosis.kind).toBe("FIRST_TURN");
    expect(t2.diagnosis.baselineUnreliable).toBe(true);
    expect(t2.diagnosis.wastedUsd).toBeNull();
    expect(t2.diagnosis.wastedTokens).toBe(0);
    expect(t2.diagnosis.summary).toMatch(new RegExp(`^No reliable comparison: this request may continue turn #${t1.turnIndex} after a context compaction`));
    expect(t2.diagnosis.summary).toMatch(/recorded without a diagnosis/);
    const hydrated = store.getSessionTurns("s")[1].diagnosis;
    expect(hydrated.baselineUnreliable).toBe(true);
    expect(hydrated.wastedUsd).toBeNull();
    const s = store.getSessionSummary("s")!;
    expect(s.breakCount).toBe(0);
    expect(s.compactionCount).toBe(0);
    expect(s.totalWastedTokens).toBe(0);
    expect(store.getLiveSessionSummary("s")).toEqual(s);
  });

  it("with the pure diagnosis the same request keeps its measured loss (unchanged)", () => {
    const store = newStore();
    const t1 = record(store, body(history(20)), longUsage, true);
    const t2 = record(store, body([{ role: "user", content: CC_SUMMARY }]), partialUsage, true);
    expect(t2.diagnosis.prevTurnIndex).toBe(t1.turnIndex);
    // The kept part's proven shortfall (eighth review, B8-01): uncached tokens beyond the summary's bytes.
    const newBytes = detectCompaction("anthropic", JSON.parse(t1.rawRequestBody), JSON.parse(t2.rawRequestBody))!.newItemBytes;
    expect(t2.diagnosis.wastedTokens).toBe(82_800 - 45_000 - newBytes);
    expect(t2.diagnosis.baselineUnreliable).toBeUndefined();
  });

  it("a first turn with no turn to continue is an ordinary first turn", () => {
    const store = newStore();
    const t1 = record(store, body(history(1)), longUsage, false);
    expect(t1.diagnosis.kind).toBe("FIRST_TURN");
    expect(t1.diagnosis.baselineUnreliable).toBeUndefined();
    expect(t1.diagnosis.wastedUsd).toBe(0);
    // Another session's long turn is no predecessor either.
    record(store, body(history(20), "b5e8d2a4-1c3f-4e6a-8b7d-9f0a1c2e3d4b"), longUsage, false);
    const t3 = record(store, body([{ role: "user", content: "Write a CSV parser in Rust." }]), partialUsage, false);
    expect(t3.diagnosis.kind).toBe("FIRST_TURN");
    expect(t3.diagnosis.baselineUnreliable).toBeUndefined();
    expect(t3.diagnosis.wastedUsd).toBe(0);
  });

  it("a request compared with its own proven parent is unaffected", () => {
    const store = newStore();
    record(store, body(history(1)), longUsage, false);
    record(store, body(history(19)), longUsage, false);
    const t3 = record(store, body(history(3)), longUsage, false);
    expect(t3.diagnosis.kind).not.toBe("FIRST_TURN");
    expect(t3.diagnosis.prevTurnIndex).toBe(1);
    expect(t3.diagnosis.baselineUnreliable).toBeUndefined();
  });
});
