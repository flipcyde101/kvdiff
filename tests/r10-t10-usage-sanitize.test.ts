import { describe, expect, it } from "vitest";
import { estimateCost, reconcileCacheWriteSplit } from "../src/pricing.js";
import { effectivePromptTokens } from "../src/usage.js";
import type { TokenUsage } from "../src/types.js";

/**
 * Neon T10: an invalid optional counter (NaN, an infinity, a negative) is no count, so it is absent,
 * not 0. A TTL bucket read as 0 would make the other bucket the inferred remainder and flip the
 * pricing to the opposite lifetime. The effective prompt size and the write split never return a
 * non-finite number either.
 */

const base: TokenUsage = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000, outputTokens: 0, totalPromptTokens: 1_000_000 };
const price = (u: TokenUsage, ttl1h = false) => estimateCost("claude-sonnet-4-5", u, 0, { provider: "anthropic", ttl1h }).cacheWriteCostUsd;

describe("T10: invalid optional counters are absent", () => {
  it("an invalid 5m bucket prices like no split, at the request's lifetime", () => {
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(price({ ...base, cacheWrite5mTokens: bad })).toBeCloseTo(price(base), 10);
      expect(price({ ...base, cacheWrite1hTokens: bad }, true)).toBeCloseTo(price(base, true), 10);
    }
    expect(price(base)).toBeCloseTo(3.75, 6);
    expect(price(base, true)).toBeCloseTo(6, 6);
  });

  it("the write split ignores an invalid bucket", () => {
    expect(reconcileCacheWriteSplit({ cacheWriteTokens: 1_000, cacheWrite5mTokens: Number.NaN })).toEqual({ write5mTokens: 1_000, write1hTokens: 0, reasons: [] });
    expect(reconcileCacheWriteSplit({ cacheWriteTokens: Number.POSITIVE_INFINITY })).toEqual({ write5mTokens: 0, write1hTokens: 0, reasons: [] });
  });

  it("the effective prompt size is always finite", () => {
    const u: TokenUsage = { inputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 500, outputTokens: 10, totalPromptTokens: 1_500 };
    expect(effectivePromptTokens({ ...u, cacheWrite5mTokens: Number.NaN })).toBe(1_500);
    expect(effectivePromptTokens({ ...u, effectivePromptTokens: Number.POSITIVE_INFINITY })).toBe(1_500);
    expect(effectivePromptTokens({ ...u, inputTokens: Number.POSITIVE_INFINITY })).toBe(1_500);
    expect(effectivePromptTokens({ ...u, totalPromptTokens: Number.NaN })).toBe(1_500);
  });

  it("control: valid buckets keep their split", () => {
    expect(reconcileCacheWriteSplit({ cacheWriteTokens: 1_000, cacheWrite5mTokens: 400 })).toEqual({ write5mTokens: 400, write1hTokens: 600, reasons: ["CACHE_WRITE_SPLIT_INFERRED"] });
  });
});
