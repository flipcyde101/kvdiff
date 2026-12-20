import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { TurnRecord } from "../src/types.js";

/**
 * Sixth review, R10: a truncated search that the newest candidate does not decide gives no
 * actionable comparison, even when a weaker ancestor was among the candidates read, and the
 * truncation is recorded on the turn whatever its diagnosis.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const claude = "claude-sonnet-4-5";
const u = (t: string) => ({ role: "user", content: t });
const a = (t: string) => ({ role: "assistant", content: t });
const usage = { inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 100, outputTokens: 50, totalPromptTokens: 2_200 };
const bodyOf = (messages: unknown[]) => JSON.stringify({ model: claude, system: "sys", messages });

function put(store: KvStore, messages: unknown[], startedAt: number): void {
  store.recordTurn({
    sessionId: "s", turnIndex: store.getNextTurnIndex("s"), timestampMs: startedAt + 100, requestStartedMs: startedAt,
    provider: "anthropic", endpoint: "/v1/messages", model: claude, statusCode: 200, latencyMs: 100, healed: false, healChanges: [], usage,
    diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 },
    rawRequestBody: bodyOf(messages),
  });
}

describe("R10: a visible weaker ancestor behind a truncated search", () => {
  function seeded(): KvStore {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    store.createSession({ id: "s", label: "s", healed: false });
    // Oldest, just outside the bound: the stronger ancestor [U, A, B].
    put(store, [u("U"), a("A"), u("B")], 1_000);
    // The visible weaker ancestor, then 2,047 newer helper branches.
    put(store, [u("U"), a("A")], 2_000);
    for (let i = 0; i < 2_047; i++) put(store, [u("U"), a(`helper ${i}`)], 3_000 + i);
    return store;
  }
  const target = [u("U"), a("A"), u("B"), a("C")];

  it("selectBaseline returns no comparison and reports the truncation", () => {
    const store = seeded();
    const fp = extractConversationFingerprint("anthropic", Buffer.from(bodyOf(target), "utf8"));
    const sel = store.selectBaseline("s", "anthropic", fp, { startedAtMs: 1e9 });
    expect(sel.searchTruncated).toBe(true);
    expect(sel.turn).toBeNull();
    expect(store.findBaselineTurn("s", "anthropic", fp, { startedAtMs: 1e9 })).toBeNull();
  });

  it("the recorded turn, hydrated row and both summaries carry no loss and the truncation", () => {
    const store = seeded();
    const raw = Buffer.from(bodyOf(target), "utf8");
    const fp = extractConversationFingerprint("anthropic", raw);
    const missUsage = { inputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 200, outputTokens: 50, totalPromptTokens: 2_200 };
    const at = 1e9;
    const diagnose = (prev: TurnRecord | null) =>
      diagnoseCacheBreak({ provider: "anthropic", prevTurn: prev, currBody: raw, currModel: claude, currTimestampMs: at + 100, currRequestStartMs: at, currUsage: missUsage });
    const before = store.getSessionSummary("s")!.totalWastedTokens;
    store.getLiveSessionSummary("s");
    const t = store.recordTurnAtomic(
      "s", "anthropic", fp,
      (prev, turnIndex) => ({
        sessionId: "s", turnIndex, timestampMs: at + 100, requestStartedMs: at, provider: "anthropic", endpoint: "/v1/messages",
        model: claude, statusCode: 200, latencyMs: 100, healed: false, healChanges: [], usage: missUsage,
        diagnosis: diagnose(prev), rawRequestBody: raw.toString("utf8"),
      }),
      { requestStartedMs: at, diagnose }
    );
    expect(t.diagnosis.prevTurnIndex).toBeNull();
    expect(t.diagnosis.wastedTokens).toBe(0);
    expect(t.diagnosis.baselineSearchTruncated).toBe(true);
    const hydrated = store.getSessionTurns("s").find((x) => x.id === t.id)!;
    expect(hydrated.diagnosis.baselineSearchTruncated).toBe(true);
    expect(hydrated.diagnosis.prevTurnIndex).toBeNull();
    expect(store.getSessionSummary("s")!.totalWastedTokens).toBe(before);
    expect(store.getLiveSessionSummary("s")!.totalWastedTokens).toBe(before);
  });
});
