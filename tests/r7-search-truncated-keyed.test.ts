import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { CacheDiagnosis, TokenUsage, TurnRecord } from "../src/types.js";
import { CC_SUMMARY_OPENING, SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";
import { DEMO_SUMMARY_DETAIL, DEMO_SYSTEM, DEMO_TOOLS } from "./helpers/compaction-sizes.js";

/**
 * Seventh review, R10 (Astra's open question): the sixth-round test of a truncated ancestor search
 * is keyless, so it never met a provisional compaction comparison. Here every request carries a
 * Claude Code session and the request is structured as an agent's continuation of the newest long
 * turn, while earlier requests already start with the same summary. A compaction's summary is new:
 * a request whose opener was sent before continues the conversation that summary opened (a proven
 * parent), or, behind a truncated search, nothing shows which turn it continues. Either way it is
 * not confirmed as a compaction of the long turn.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const model = "claude-sonnet-4-5";
// R04: sized like the demo, so the request can hold the 82,800 tokens measured after the compaction.
const system = DEMO_SYSTEM;
const tools = DEMO_TOOLS;
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Audit checkout webhook idempotency." : `Turn ${i}: inspected the webhook handler.` }));
const summary = { role: "user", content: `${CC_SUMMARY_OPENING} a per-event lock key now serializes the webhook deliveries. ${DEMO_SUMMARY_DETAIL}` };
const next = { role: "user", content: "Add a regression test that replays the same webhook twice in parallel." };
const body = (messages: unknown[]) => ({ model, max_tokens: 4096, metadata: claudeCodeMetadata(SESSION_A), system, tools, messages });
const hitUsage: TokenUsage = { inputTokens: 100, cacheReadTokens: 78_000, cacheWriteTokens: 300, outputTokens: 50, totalPromptTokens: 78_400 };
const afterCompaction: TokenUsage = { inputTokens: 160, cacheReadTokens: 78_000, cacheWriteTokens: 4_640, outputTokens: 520, totalPromptTokens: 82_800 };

function put(store: KvStore, messages: unknown[], startedAt: number, usage: TokenUsage = hitUsage): TurnRecord {
  return store.recordTurn({
    sessionId: "s", turnIndex: store.getNextTurnIndex("s"), timestampMs: startedAt + 100, requestStartedMs: startedAt,
    provider: "anthropic", endpoint: "/v1/messages", model, statusCode: 200, latencyMs: 100, healed: false, healChanges: [], usage,
    diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 },
    rawRequestBody: JSON.stringify(body(messages)),
  });
}

function recordAtomic(store: KvStore, messages: unknown[], at: number, usage: TokenUsage): TurnRecord {
  const raw = Buffer.from(JSON.stringify(body(messages)), "utf8");
  const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
    diagnoseCacheBreak({ provider: "anthropic", prevTurn: prev, currBody: raw, currModel: model, currTimestampMs: at + 200, currRequestStartMs: at, currUsage: usage });
  return store.recordTurnAtomic(
    "s", "anthropic", extractConversationFingerprint("anthropic", raw),
    (prev, turnIndex): NewTurn => ({
      sessionId: "s", turnIndex, timestampMs: at + 200, requestStartedMs: at, provider: "anthropic", endpoint: "/v1/messages",
      model, statusCode: 200, latencyMs: 200, healed: false, healChanges: [], usage,
      diagnosis: diagnose(prev), rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: at, diagnose }
  );
}

/**
 * `opened` earlier requests that start with the summary (the oldest is the summary alone, a proven
 * parent of [summary, next]), then the long conversation the request may have compacted.
 */
function seeded(opened: number): { store: KvStore; long: TurnRecord; parent: TurnRecord | null } {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  const parent = opened > 0 ? put(store, [summary], 1_000) : null;
  for (let i = 1; i < opened; i++) put(store, [summary, { role: "assistant", content: `helper ${i}` }], 1_000 + i);
  put(store, history(1), 100_000, { inputTokens: 1_200, cacheReadTokens: 0, cacheWriteTokens: 79_200, outputTokens: 50, totalPromptTokens: 80_400 });
  const long = put(store, history(16), 115_000, { inputTokens: 100, cacheReadTokens: 113_900, cacheWriteTokens: 2_400, outputTokens: 50, totalPromptTokens: 116_400 });
  return { store, long, parent };
}
const target = [summary, next];
const targetRaw = Buffer.from(JSON.stringify(body(target)), "utf8");
const targetFp = extractConversationFingerprint("anthropic", targetRaw);
const diagnoseTarget = (prev: TurnRecord | null): CacheDiagnosis =>
  diagnoseCacheBreak({ provider: "anthropic", prevTurn: prev, currBody: targetRaw, currModel: model, currTimestampMs: 130_200, currRequestStartMs: 130_000, currUsage: afterCompaction });

describe("R10: a request whose opener was sent before is no compaction of the newest long turn", () => {
  it("control: no earlier request starts with the summary, so the long turn is the confirmed predecessor", () => {
    const { store, long } = seeded(0);
    const t = recordAtomic(store, target, 130_000, afterCompaction);
    expect(t.diagnosis.kind).toBe("COMPACTED");
    expect(t.diagnosis.prevTurnIndex).toBe(long.turnIndex);
    expect(store.getSessionSummary("s")!.compactionCount).toBe(1);
  });

  it("an earlier request that is the summary alone is the proven parent: compared with it, no compaction", () => {
    const { store, long, parent } = seeded(1);
    const sel = store.selectBaseline("s", "anthropic", targetFp, { startedAtMs: 130_000 });
    expect(sel.turn?.turnIndex).toBe(parent!.turnIndex);
    expect(sel.turn?.baselineRelation).toBe("ancestor");
    // The long turn is still reported (the proxy pins no timestamp while one exists), never used.
    expect(sel.compactionCandidate?.turnIndex).toBe(long.turnIndex);
    expect(store.findBaselineTurn("s", "anthropic", targetFp, { startedAtMs: 130_000, diagnose: diagnoseTarget })?.turnIndex).toBe(parent!.turnIndex);

    const t = recordAtomic(store, target, 130_000, afterCompaction);
    expect(t.diagnosis.kind).not.toBe("COMPACTED");
    expect(t.diagnosis.prevTurnIndex).toBe(parent!.turnIndex);
    expect(t.diagnosis.compaction).toBeUndefined();
    expect(t.diagnosis.baselineSearchTruncated).toBeUndefined();
    expect(store.getSessionSummary("s")!.compactionCount).toBe(0);
  });

  it("behind a truncated search the long turn is not the comparison either", () => {
    const { store, long } = seeded(2_049);
    const sel = store.selectBaseline("s", "anthropic", targetFp, { startedAtMs: 130_000 });
    expect(sel.searchTruncated).toBe(true);
    expect(sel.turn).toBeNull();
    expect(sel.unreliableCandidates).toBe(2_048);
    expect(sel.compactionCandidate?.turnIndex).toBe(long.turnIndex);
    expect(store.findBaselineTurn("s", "anthropic", targetFp, { startedAtMs: 130_000, diagnose: diagnoseTarget })).toBeNull();
  });

  it("the recorded turn is not compared: no compaction, no loss, the truncation recorded, both summaries agree", () => {
    const { store } = seeded(2_049);
    const before = store.getSessionSummary("s")!;
    store.getLiveSessionSummary("s");
    const t = recordAtomic(store, target, 130_000, afterCompaction);
    expect(t.diagnosis.kind).toBe("FIRST_TURN");
    expect(t.diagnosis.prevTurnIndex).toBeNull();
    expect(t.diagnosis.compaction).toBeUndefined();
    expect(t.diagnosis.baselineUnreliable).toBe(true);
    expect(t.diagnosis.baselineSearchTruncated).toBe(true);
    expect(t.diagnosis.wastedTokens).toBe(0);
    const hydrated = store.getSessionTurns("s").find((x) => x.id === t.id)!;
    expect(hydrated.diagnosis.kind).toBe("FIRST_TURN");
    expect(hydrated.diagnosis.baselineSearchTruncated).toBe(true);
    expect(hydrated.diagnosis.compaction).toBeUndefined();
    for (const s of [store.getSessionSummary("s")!, store.getLiveSessionSummary("s")!]) {
      expect(s.turnCount).toBe(before.turnCount + 1);
      expect(s.compactionCount).toBe(0);
      expect(s.compactionRecacheUsd).toBe(0);
      expect(s.breakCount).toBe(before.breakCount);
      expect(s.totalWastedTokens).toBe(before.totalWastedTokens);
      // Not compared, so its loss is unknown, never a measured $0 (eighth review, R10).
      expect(t.diagnosis.wastedUsd).toBeNull();
      expect(s.wasteUnknownTurnCount).toBe((before.wasteUnknownTurnCount ?? 0) + 1);
      expect(s.totalWastedUsd).toBeNull();
    }
  });
});
