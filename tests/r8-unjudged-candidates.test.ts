import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { CacheDiagnosis, TokenUsage, TurnRecord } from "../src/types.js";
import { SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";

/**
 * Eighth review (Neon R05, R10, R13; Astra F01, B8-05). A compaction candidate the store could not
 * judge is recorded as unjudged (not_judged), never as "not a compaction", and a request with no
 * other comparison then has an unknown loss, never a measured $0:
 * - the candidate's body is not available (privacy mode, eviction, restart, prune) or this turn's
 *   usage was not measured (R05);
 * - a possible predecessor linked only by a cache-routing key or a system prompt, recorded without
 *   the pure diagnosis (F01);
 * - a first turn with no reliable comparison at all (R10).
 * An earlier turn that already opened with this request's first message, however long, means the
 * request is no fresh compaction (R13). A predecessor that shares the conversation identity but not
 * one chain is described as such (B8-05).
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const claude = "claude-sonnet-4-5";
let clock = 1_767_500_000_000;
function record(store: KvStore, body: unknown, usage: TokenUsage, opts: { judge?: boolean; storeBody?: boolean } = {}): TurnRecord {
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
    { requestStartedMs: at, ...(opts.storeBody === false ? { storeBody: false } : {}), ...(opts.judge === false ? {} : { diagnose }) }
  );
}
function newStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}

const system = [{ type: "text", text: "You are Claude Code, an interactive CLI coding agent.", cache_control: { type: "ephemeral" } }];
const tools = [{ name: "bash_exec", description: "Execute a shell command. " + "x".repeat(150_000), input_schema: { type: "object" } }];
const history = (n: number, lead = "Fix the duplicate charge race.") =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? lead : `Step ${i}: ran the tests again.` }));
const CC_SUMMARY =
  "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: " +
  "a per-event lock now serializes the webhook deliveries.";
const longUsage: TokenUsage = { inputTokens: 100, cacheReadTokens: 120_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 122_000 };
const afterUsage: TokenUsage = { inputTokens: 800, cacheReadTokens: 40_000, cacheWriteTokens: 1_000, outputTokens: 50, totalPromptTokens: 41_800 };
const claudeBody = (messages: unknown[]) => ({ metadata: claudeCodeMetadata(SESSION_A), model: claude, system, tools, messages });
const plainBody = (messages: unknown[]) => ({ model: claude, system, tools, messages });

function expectUnknownFirstTurn(d: CacheDiagnosis): void {
  expect(d.kind).toBe("FIRST_TURN");
  expect(d.baselineUnreliable).toBe(true);
  expect(d.wastedUsd).toBeNull();
  expect(d.summary).toMatch(/unmeasured/);
}

describe("R05: a candidate whose body is not available is not judged, and the loss is unknown", () => {
  it("privacy mode (the candidate's body was never stored)", () => {
    const store = newStore();
    const t1 = record(store, claudeBody(history(20)), longUsage, { storeBody: false });
    const t2 = record(store, claudeBody([{ role: "user", content: CC_SUMMARY }]), afterUsage, { storeBody: false });
    expect(t2.diagnosis.compactionCandidateRejected).toMatchObject({ candidateTurnIndex: t1.turnIndex, link: "predecessor", reason: "not_judged" });
    expectUnknownFirstTurn(t2.diagnosis);
    const reread = store.getSessionTurns("s")[1].diagnosis;
    expect(reread.wastedUsd).toBeNull();
    const s = store.getSessionSummary("s")!;
    expect(s.wasteUnknownTurnCount).toBeGreaterThanOrEqual(1);
    expect(store.getLiveSessionSummary("s")).toEqual(s);
  });

  it("this turn's usage was not measured: the rejection says not judged, never not a compaction", () => {
    const store = newStore();
    record(store, claudeBody(history(20)), longUsage);
    const unmeasured: TokenUsage = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalPromptTokens: 0, usageAvailable: false };
    const t2 = record(store, claudeBody([{ role: "user", content: CC_SUMMARY }]), unmeasured);
    expect(t2.diagnosis.kind).toBe("USAGE_UNAVAILABLE");
    expect(t2.diagnosis.compactionCandidateRejected?.reason).toBe("not_judged");
    expect(t2.diagnosis.wastedUsd).toBeNull();
  });

  it("a judged non-compaction is still not_compaction", () => {
    const store = newStore();
    record(store, claudeBody(history(20)), longUsage);
    const t2 = record(store, claudeBody([{ role: "user", content: CC_SUMMARY }]), afterUsage);
    expect(t2.diagnosis.compactionCandidateRejected?.reason).not.toBe("not_judged");
  });
});

describe("F01: a possible predecessor recorded without the pure diagnosis is not judged", () => {
  it("no conversation identity, no callback: named, unjudged, unknown loss", () => {
    const store = newStore();
    const t1 = record(store, plainBody(history(20)), longUsage, { judge: false });
    const t2 = record(store, plainBody([{ role: "user", content: CC_SUMMARY }]), afterUsage, { judge: false });
    expect(t2.diagnosis.compactionCandidateRejected).toMatchObject({ candidateTurnIndex: t1.turnIndex, link: "unproven", reason: "not_judged" });
    expectUnknownFirstTurn(t2.diagnosis);
  });

  it("with the callback the same request is a note with an unknown loss, as before", () => {
    const store = newStore();
    record(store, plainBody(history(20)), longUsage);
    const t2 = record(store, plainBody([{ role: "user", content: CC_SUMMARY }]), afterUsage);
    expect(t2.diagnosis.compaction?.predecessorTurnIndex).toBeDefined();
    expect(t2.diagnosis.wastedUsd).toBeNull();
  });
});

describe("R10: a first turn with no reliable comparison has an unknown loss", () => {
  it("history with no proven parent: not a measured $0", () => {
    const store = newStore();
    const t1 = record(store, plainBody(history(3, "A conversation kvdiff never saw begin.")), longUsage);
    expect(t1.diagnosis.kind).toBe("FIRST_TURN");
    expect(t1.diagnosis.baselineUnreliable).toBe(true);
    expect(t1.diagnosis.wastedUsd).toBeNull();
    const s = store.getSessionSummary("s")!;
    expect(s.knownWastedUsd).toBeNull();
    expect(s.wasteUnknownTurnCount).toBe(1);
    expect(store.getLiveSessionSummary("s")).toEqual(s);
  });

  it("a single-message opener is a real first turn with a measured $0", () => {
    const store = newStore();
    const t1 = record(store, plainBody(history(1)), longUsage);
    expect(t1.diagnosis.kind).toBe("FIRST_TURN");
    expect(t1.diagnosis.baselineUnreliable).toBeUndefined();
    expect(t1.diagnosis.wastedUsd).toBe(0);
  });
});

describe("R13: an earlier, longer turn that opened with the same message rules out a fresh compaction", () => {
  it("the summary opened an earlier turn: no compaction of the newest chain", () => {
    const store = newStore();
    const summary = { role: "user", content: CC_SUMMARY };
    // kvdiff attached after an earlier compaction: turn 1 opens with the summary.
    record(store, claudeBody([summary, ...history(4).slice(1)]), longUsage);
    record(store, claudeBody(history(6, "Another task.")), longUsage);
    record(store, claudeBody(history(8, "Another task.")), longUsage);
    const t4 = record(store, claudeBody([summary, { role: "user", content: "Now the tests." }]), afterUsage);
    expect(t4.diagnosis.kind).not.toBe("COMPACTED");
    expect(t4.diagnosis.compaction).toBeUndefined();
    expect(t4.diagnosis.compactionCandidateRejected?.reason).toBe("opener_sent_before");
  });
});

describe("B8-05: a predecessor that shares the conversation identity but not one chain", () => {
  it("is described as divergent, not as lacking identity", () => {
    const store = newStore();
    // Same Claude session and system prompt: branch A, then the longer branch B, then B's summary.
    record(store, claudeBody(history(12, "Branch A.")), longUsage);
    const b = record(store, claudeBody(history(20, "Branch B.")), longUsage);
    const t3 = record(store, claudeBody([{ role: "user", content: CC_SUMMARY }]), afterUsage);
    expect(t3.diagnosis.compaction?.predecessorTurnIndex).toBe(b.turnIndex);
    expect(t3.diagnosis.summary).not.toMatch(/no conversation identity/);
    expect(t3.diagnosis.summary).toMatch(/do not form one chain/);
  });

  it("without identity the note still says so", () => {
    const store = newStore();
    record(store, plainBody(history(20)), longUsage);
    const t2 = record(store, plainBody([{ role: "user", content: CC_SUMMARY }]), afterUsage);
    expect(t2.diagnosis.summary).toMatch(/no conversation identity/);
  });
});

describe("Astra B9-02, Neon S12: a single message an earlier turn opened with is no measured first turn", () => {
  it("the opener was sent before: no reliable comparison, an unknown loss", () => {
    const store = newStore();
    const summary = { role: "user", content: CC_SUMMARY };
    // Turn 1 opened with the summary; a different, longer history is the newest chain.
    record(store, claudeBody([summary, ...history(4).slice(1)]), longUsage);
    record(store, claudeBody(history(20, "Another task.")), longUsage);
    const t3 = record(store, claudeBody([summary]), afterUsage);
    expect(t3.diagnosis.compactionCandidateRejected?.reason).toBe("opener_sent_before");
    expect(t3.diagnosis.kind).toBe("FIRST_TURN");
    expect(t3.diagnosis.baselineUnreliable).toBe(true);
    expect(t3.diagnosis.wastedUsd).toBeNull();
    expect(t3.diagnosis.summary).toMatch(/opened with this request's first message/);
    expect(t3.diagnosis.summary).not.toMatch(/Initial turn/);
  });

  it("a genuinely unseen single-message opener keeps its measured zero", () => {
    const store = newStore();
    const t1 = record(store, claudeBody([{ role: "user", content: "Hello there." }]), longUsage);
    expect(t1.diagnosis.kind).toBe("FIRST_TURN");
    expect(t1.diagnosis.baselineUnreliable).toBeUndefined();
    expect(t1.diagnosis.wastedUsd).toBe(0);
  });
});
