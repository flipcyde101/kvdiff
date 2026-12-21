import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { CacheDiagnosis, TokenUsage, TurnRecord } from "../src/types.js";
import { CC_SUMMARY_OPENING, SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";
import { DEMO_SUMMARY_DETAIL, DEMO_SYSTEM, DEMO_TOOLS } from "./helpers/compaction-sizes.js";

/**
 * Seventh review, R04: a confirmed compaction whose summary is followed by another request reports
 * figures that bound its own share from above. The session says how many of its compactions are
 * such bounds, so a total built from them is never shown as exact.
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

let clock = 1_767_300_000_000;
function record(store: KvStore, body: unknown, usage: TokenUsage): TurnRecord {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const f = extractConversationFingerprint("anthropic", raw);
  clock += 15_000;
  const at = clock;
  const model = "claude-sonnet-4-5";
  const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
    diagnoseCacheBreak({ provider: "anthropic", prevTurn: prev, currBody: raw, currModel: model, currTimestampMs: at + 200, currRequestStartMs: at, currUsage: usage });
  return store.recordTurnAtomic(
    "s",
    "anthropic",
    f,
    (prev, turnIndex): NewTurn => ({
      sessionId: "s", turnIndex, timestampMs: at + 200, requestStartedMs: at, provider: "anthropic", endpoint: "/v1/messages",
      model, statusCode: 200, latencyMs: 200, healed: false, healChanges: [], usage,
      diagnosis: diagnose(prev), rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: at, diagnose }
  );
}

// The demo's shape: a small system prompt and tools, so the reads provably cover them.
// R04: sized like the demo, so the request can hold the 82,800 tokens measured after the compaction.
const system = DEMO_SYSTEM;
const tools = DEMO_TOOLS;
const history = (n: number, topic = "webhook") =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? `Audit checkout ${topic} idempotency.` : `Turn ${i}: inspected the ${topic} handler.` }));
const summary = { role: "user", content: `${CC_SUMMARY_OPENING} a per-event lock key now serializes the webhook deliveries. ${DEMO_SUMMARY_DETAIL}` };
const next = { role: "user", content: "Add a regression test that replays the same webhook twice in parallel." };
const body = (messages: unknown[]) => ({ model: "claude-sonnet-4-5", max_tokens: 4096, metadata: claudeCodeMetadata(SESSION_A), system, tools, messages });
const warm = (total: number): TokenUsage => ({ inputTokens: 1_200, cacheReadTokens: 0, cacheWriteTokens: total - 1_200, outputTokens: 50, totalPromptTokens: total });
const hit = (total: number): TokenUsage => ({ inputTokens: 100, cacheReadTokens: total - 2_500, cacheWriteTokens: 2_400, outputTokens: 50, totalPromptTokens: total });
const afterCompaction: TokenUsage = { inputTokens: 160, cacheReadTokens: 78_000, cacheWriteTokens: 4_640, outputTokens: 520, totalPromptTokens: 82_800 };

describe("R04: the session counts compactions whose re-cache figure is an upper bound", () => {
  it("a summary followed by the next request is a bound; a summary alone is exact", () => {
    const store = newStore();
    record(store, body(history(1)), warm(80_400));
    record(store, body(history(16)), hit(116_400));
    const c1 = record(store, body([summary, next]), afterCompaction);
    expect(c1.diagnosis.kind).toBe("COMPACTED");
    expect(c1.diagnosis.compaction?.attribution).toBe("upper_bound");
    let s = store.getSessionSummary("s")!;
    expect(s.compactionCount).toBe(1);
    expect(s.compactionRecacheUpperBoundCount).toBe(1);

    // The compacted conversation grows, then compacts again to a summary alone.
    const grown = [summary, next, ...history(14).slice(1)];
    record(store, body(grown), hit(118_000));
    const c2 = record(store, body([{ role: "user", content: `${CC_SUMMARY_OPENING} the regression test passes. ${DEMO_SUMMARY_DETAIL}` }]), afterCompaction);
    expect(c2.diagnosis.kind).toBe("COMPACTED");
    expect(c2.diagnosis.compaction?.attribution).toBeUndefined();
    s = store.getSessionSummary("s")!;
    expect(s.compactionCount).toBe(2);
    expect(s.compactionRecacheUpperBoundCount).toBe(1);

    // The live aggregate, a fresh aggregation and the session list agree.
    expect(store.listSessions().find((x) => x.id === "s")).toEqual(s);
    expect(store.listSessions().find((x) => x.id === "s")!.compactionRecacheUpperBoundCount).toBe(1);
  });

  it("is 0 on a session without compactions, and on a new session", () => {
    const store = newStore();
    expect(store.createSession({ id: "t", label: "t", healed: false }).compactionRecacheUpperBoundCount).toBe(0);
    record(store, body(history(1)), warm(80_400));
    expect(store.getSessionSummary("s")!.compactionRecacheUpperBoundCount).toBe(0);
  });
});

/**
 * Seventh review, N25: a request without a system prompt has no system hash. The compaction lookup
 * required one, so a tool-only conversation could never be compared with the turn it compacted.
 */
describe("N25: a conversation without a system prompt can be compacted too", () => {
  // R04: the tools carry the bytes the demo's system prompt would, so the kept part holds the 78,000 tokens read.
  const toolOnlyTools = [{ ...tools[0], description: `${tools[0].description} ${DEMO_SYSTEM}` }];
  const toolOnly = (messages: unknown[]) => ({ model: "claude-sonnet-4-5", max_tokens: 4096, metadata: claudeCodeMetadata(SESSION_A), tools: toolOnlyTools, messages });
  const fpOf = (b: unknown) => extractConversationFingerprint("anthropic", Buffer.from(JSON.stringify(b), "utf8"));

  it("the fingerprint of such a request has no system hash", () => {
    expect(fpOf(toolOnly(history(3))).systemHash).toBeNull();
    expect(fpOf(body(history(3))).systemHash).not.toBeNull();
  });

  it("a Claude Code session with tools and no system field: the compaction is compared with its predecessor", () => {
    const store = newStore();
    record(store, toolOnly(history(1)), warm(80_400));
    const before = record(store, toolOnly(history(16)), hit(116_400));
    const compacted = toolOnly([summary, next]);
    const sel = store.selectBaseline("s", "anthropic", fpOf(compacted));
    expect(sel.compactionCandidate?.turnIndex).toBe(before.turnIndex);
    expect(sel.compactionCandidate?.baselineRelation).toBe("predecessor");
    const c = record(store, compacted, afterCompaction);
    expect(c.diagnosis.kind).toBe("COMPACTED");
    expect(c.diagnosis.prevTurnIndex).toBe(before.turnIndex);
    expect(store.getSessionSummary("s")!.compactionCount).toBe(1);
  });

  it("a request without a system prompt is not a compaction of a turn that had one, nor the reverse", () => {
    const store = newStore();
    record(store, body(history(1)), warm(80_400));
    record(store, body(history(16)), hit(116_400));
    const sel = store.selectBaseline("s", "anthropic", fpOf(toolOnly([summary, next])));
    expect(sel.compactionCandidate).toBeNull();
    expect(sel.possiblePredecessor).toBeNull();

    const other = newStore();
    record(other, toolOnly(history(1)), warm(80_400));
    record(other, toolOnly(history(16)), hit(116_400));
    const back = other.selectBaseline("s", "anthropic", fpOf(body([summary, next])));
    expect(back.compactionCandidate).toBeNull();
    expect(back.possiblePredecessor).toBeNull();
  });

  it("without a conversation identity the systemless turn is only a possible predecessor", () => {
    const store = newStore();
    const anonymous = (messages: unknown[]) => ({ model: "claude-sonnet-4-5", max_tokens: 4096, tools, messages });
    record(store, anonymous(history(1)), warm(80_400));
    const before = record(store, anonymous(history(16)), hit(116_400));
    const sel = store.selectBaseline("s", "anthropic", fpOf(anonymous([summary, next])));
    expect(sel.compactionCandidate).toBeNull();
    expect(sel.possiblePredecessor?.turnIndex).toBe(before.turnIndex);
    const c = record(store, anonymous([summary, next]), afterCompaction);
    expect(c.diagnosis.kind).not.toBe("COMPACTED");
    expect(c.diagnosis.compaction).toMatchObject({ confidence: "possible", predecessorTurnIndex: before.turnIndex });
    expect(store.getSessionSummary("s")!).toMatchObject({ compactionCount: 0, breakCount: 0 });
  });
});
