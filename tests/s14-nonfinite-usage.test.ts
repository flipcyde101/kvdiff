import { describe, expect, it } from "vitest";
import { estimateCost } from "../src/pricing.js";

/** Neon S14: a NaN or infinite counter is cleared like a negative one, never folded into a price. */

const base = { inputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalPromptTokens: 100_000 };

describe("non-finite counters", () => {
  it("a NaN output count does not zero a valid cost", () => {
    const clean = estimateCost("claude-sonnet-4-5", base, 0, { provider: "anthropic" });
    const nan = estimateCost("claude-sonnet-4-5", { ...base, outputTokens: Number.NaN }, 0, { provider: "anthropic" });
    expect(clean.costUsd).toBeGreaterThan(0);
    expect(nan.costUsd).toBeCloseTo(clean.costUsd, 12);
  });

  it("every figure stays finite for NaN and infinite counters", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      for (const key of ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "cacheWrite5mTokens", "cacheWrite1hTokens", "outputTokens"] as const) {
        const est = estimateCost("claude-sonnet-4-5", { ...base, [key]: bad }, 0, { provider: "anthropic" });
        for (const [name, v] of Object.entries(est)) {
          if (typeof v === "number") expect(Number.isFinite(v), `${key}=${bad} ${name}`).toBe(true);
        }
      }
    }
  });

  it("an infinite input count does not move the request to long-context pricing", () => {
    const clean = estimateCost("claude-sonnet-4-5", { ...base, inputTokens: 1_000, totalPromptTokens: 1_000 }, 0, { provider: "anthropic" });
    const inf = estimateCost("claude-sonnet-4-5", { ...base, inputTokens: Number.POSITIVE_INFINITY, totalPromptTokens: 1_000 }, 0, { provider: "anthropic" });
    expect(inf.pricingTier).toBe(clean.pricingTier);
  });
});
