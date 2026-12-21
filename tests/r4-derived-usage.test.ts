import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { TokenUsage } from "../src/types.js";

/** Fourth review, D05: a stale derived prompt count never splits live and persisted metrics. */

const stores: KvStore[] = [];
afterEach(() => {
  while (stores.length > 0) stores.pop()!.close();
});

function record(store: KvStore, usage: TokenUsage) {
  return store.recordTurn({
    sessionId: "s", turnIndex: 1, timestampMs: 1_766_000_000_000, provider: "anthropic", endpoint: "/v1/messages",
    model: "claude-sonnet-4-5", statusCode: 200, latencyMs: 10, healed: false, healChanges: [], usage,
    diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 10_000 / 111_000 },
    rawRequestBody: "{}", generationStatus: "complete",
  });
}

describe("D05: derived prompt counts are recomputed, never trusted from the caller", () => {
  it("corrected write buckets with a stale effectivePromptTokens of 90,000", () => {
    const store = new KvStore(":memory:");
    stores.push(store);
    const t = record(store, {
      inputTokens: 1_000, cacheReadTokens: 10_000, cacheWriteTokens: 60_000, cacheWrite5mTokens: 100_000,
      outputTokens: 50, totalPromptTokens: 71_000, effectivePromptTokens: 90_000,
    });
    expect(t.usage.effectivePromptTokens).toBe(111_000);
    const live = store.getLiveSessionSummary("s")!;
    expect(live.weightedCacheHitRate).toBeCloseTo(10_000 / 111_000, 10);
    expect(store.getSessionSummary("s")).toEqual(live);
  });

  it("buckets that now reconcile to the reported prompt drop the obsolete derived value", () => {
    const store = new KvStore(":memory:");
    stores.push(store);
    const t = record(store, {
      inputTokens: 1_000, cacheReadTokens: 10_000, cacheWriteTokens: 60_000, cacheWrite5mTokens: 60_000,
      outputTokens: 50, totalPromptTokens: 71_000, effectivePromptTokens: 90_000,
    });
    expect(t.usage.effectivePromptTokens).toBeUndefined();
    expect(store.getSessionTurnSummaries("s")[0].usage.effectivePromptTokens).toBeUndefined();
    const live = store.getLiveSessionSummary("s")!;
    expect(live.weightedCacheHitRate).toBeCloseTo(10_000 / 71_000, 10);
    expect(store.getSessionSummary("s")).toEqual(live);
  });
});
