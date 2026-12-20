import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { CacheBreakKind, GenerationStatus, TokenUsage } from "../src/types.js";

/** Sixth review, D05: a turn that is not a complete measurement keeps no caller-supplied rate. */

const stores: KvStore[] = [];
afterEach(() => {
  while (stores.length > 0) stores.pop()!.close();
});

const counters: TokenUsage = { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 };

function record(usage: TokenUsage, kind: CacheBreakKind, generationStatus: GenerationStatus) {
  const store = new KvStore(":memory:");
  stores.push(store);
  const t = store.recordTurn({
    sessionId: "s", turnIndex: 1, timestampMs: 1_766_000_000_000, provider: "anthropic", endpoint: "/v1/messages",
    model: "claude-sonnet-4-5", statusCode: 200, latencyMs: 10, healed: false, healChanges: [], usage,
    diagnosis: { kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: null, cacheHitRate: 0.8 },
    rawRequestBody: "{}", generationStatus,
  });
  return { t, store };
}

describe("D05: a stale 80% rate never survives on an unmeasured turn", () => {
  it("unavailable usage", () => {
    const { t, store } = record({ ...counters, inputTokens: 0, cacheReadTokens: 0, totalPromptTokens: 0, usageAvailable: false }, "USAGE_UNAVAILABLE", "complete");
    expect(t.diagnosis.cacheHitRate).toBeNull();
    expect(store.getSessionTurnSummaries("s")[0].diagnosis.cacheHitRate).toBeNull();
  });
  it("a failed generation with complete-looking counters", () => {
    const { t, store } = record(counters, "NONE", "provider_error");
    expect(t.diagnosis.cacheHitRate).toBeNull();
    expect(store.getSessionTurnSummaries("s")[0].diagnosis.cacheHitRate).toBeNull();
  });
  it("a USAGE_UNAVAILABLE diagnosis with complete-looking counters", () => {
    const { t } = record(counters, "USAGE_UNAVAILABLE", "complete");
    expect(t.diagnosis.cacheHitRate).toBeNull();
  });
  it("a complete measurement gets its normalized rate", () => {
    const { t } = record(counters, "NONE", "complete");
    expect(t.diagnosis.cacheHitRate).toBeCloseTo(0.9, 10);
  });
});
