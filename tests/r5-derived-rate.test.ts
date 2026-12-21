import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { TokenUsage } from "../src/types.js";

/** Fifth review, D05: the per-turn hit rate comes from the normalized usage, not the caller. */

const stores: KvStore[] = [];
afterEach(() => {
  while (stores.length > 0) stores.pop()!.close();
});

function record(store: KvStore, usage: TokenUsage, cacheHitRate: number | null) {
  return store.recordTurn({
    sessionId: "s", turnIndex: 1, timestampMs: 1_766_000_000_000, provider: "anthropic", endpoint: "/v1/messages",
    model: "claude-sonnet-4-5", statusCode: 200, latencyMs: 10, healed: false, healChanges: [], usage,
    diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate },
    rawRequestBody: "{}", generationStatus: "complete",
  });
}

describe("D05: hydrated, averaged and weighted rates agree", () => {
  it("a stale supplied rate (10,000 / 111,000) on a 71,000-token prompt", () => {
    const store = new KvStore(":memory:");
    stores.push(store);
    const t = record(store, {
      inputTokens: 1_000, cacheReadTokens: 10_000, cacheWriteTokens: 60_000, cacheWrite5mTokens: 60_000,
      outputTokens: 50, totalPromptTokens: 71_000, effectivePromptTokens: 90_000,
    }, 10_000 / 111_000);
    const rate = 10_000 / 71_000;
    expect(t.diagnosis.cacheHitRate).toBeCloseTo(rate, 10);
    expect(store.getSessionTurnSummaries("s")[0].diagnosis.cacheHitRate).toBeCloseTo(rate, 10);
    const s = store.getSessionSummary("s")!;
    expect(s.avgCacheHitRate).toBeCloseTo(rate, 10);
    expect(s.weightedCacheHitRate).toBeCloseTo(rate, 10);
    expect(store.getLiveSessionSummary("s")).toEqual(s);
  });

  it("an unmeasured turn keeps no rate", () => {
    const store = new KvStore(":memory:");
    stores.push(store);
    const t = record(store, { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalPromptTokens: 0, usageAvailable: false }, null);
    expect(t.diagnosis.cacheHitRate).toBeNull();
  });
});
