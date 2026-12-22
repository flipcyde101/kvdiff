import { describe, it, expect } from "vitest";
import { estimateCost, lookupModelPricing, lookupModelPricingInfo, PRICING_AS_OF } from "../src/pricing.js";
import type { ModelRates } from "../src/types.js";
import {
  ANTHROPIC_FIXTURE,
  FIXTURE_AS_OF,
  GEMINI_FIXTURE,
  GEMINI_SCHEDULED_FIXTURE,
  MUST_BE_UNKNOWN,
  OPENAI_FIXTURE,
  type FixtureModel,
  type FixtureRates,
} from "./fixtures/official-rates-2026-12-22.js";

const OFFICIAL_SOURCES = [
  "https://platform.claude.com/docs/en/about-claude/pricing",
  "https://developers.openai.com/api/docs/pricing",
  "https://ai.google.dev/gemini-api/docs/pricing",
];

function expectRates(actual: ModelRates, expected: FixtureRates, label: string): void {
  expect(actual.inputPer1M, `${label} input`).toBe(expected.input);
  expect(actual.cacheReadPer1M, `${label} cached input`).toBe(expected.cachedInput);
  expect(actual.cacheWritePer1M, `${label} cache write`).toBe(expected.cacheWrite);
  expect(actual.cacheWrite1hPer1M, `${label} 1h cache write`).toBe(expected.cacheWrite1h);
  expect(actual.outputPer1M, `${label} output`).toBe(expected.output);
}

function checkFixture(rows: FixtureModel[], provider: "anthropic" | "openai" | "gemini"): void {
  // The fixture records the rate card on its date; scheduled changes after it are tested apart.
  const atMs = Date.parse(`${FIXTURE_AS_OF}T12:00:00Z`);
  for (const row of rows) {
    const short = lookupModelPricingInfo(row.model, provider, { promptTokens: 1_000, atMs });
    expect(short.known, `${row.model} known`).toBe(true);
    expect(short.tier).toBe("standard");
    expect(OFFICIAL_SOURCES).toContain(short.source);
    expectRates(short.rates, row.standard, row.model);
    if (row.long && row.longAbove) {
      const atThreshold = lookupModelPricingInfo(row.model, provider, { promptTokens: row.longAbove, atMs });
      expect(atThreshold.tier, `${row.model} at threshold`).toBe("standard");
      expectRates(atThreshold.rates, row.standard, `${row.model}@${row.longAbove}`);
      const above = lookupModelPricingInfo(row.model, provider, { promptTokens: row.longAbove + 1, atMs });
      expect(above.tier, `${row.model} above threshold`).toBe("long-context");
      expectRates(above.rates, row.long, `${row.model}@${row.longAbove + 1}`);
    }
  }
}

describe("dated pricing table", () => {
  it("is dated with an ISO as-of date matching the verified fixture", () => {
    expect(PRICING_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(PRICING_AS_OF).toBe(FIXTURE_AS_OF);
    expect(lookupModelPricingInfo("claude-opus-5-5").asOf).toBe(PRICING_AS_OF);
  });

  it("matches the official Anthropic rate card, including the Haiku 5.5 prompt-length tier", () => {
    checkFixture(ANTHROPIC_FIXTURE, "anthropic");
  });

  it("matches the official OpenAI Standard-tier rate card, including the 272K long-context tier", () => {
    checkFixture(OPENAI_FIXTURE, "openai");
  });

  it("matches the official Gemini rate card, including the 200K tier for 3.1 Pro", () => {
    checkFixture(GEMINI_FIXTURE, "gemini");
  });

  it("applies the scheduled 2027-01-01 Gemini Flash price change by request time", () => {
    const boundary = Date.parse(GEMINI_SCHEDULED_FIXTURE.effectiveFrom);
    for (const model of GEMINI_SCHEDULED_FIXTURE.models) {
      expectRates(
        lookupModelPricingInfo(model, "gemini", { atMs: boundary - 1 }).rates,
        GEMINI_SCHEDULED_FIXTURE.before,
        `${model} before`
      );
      expectRates(
        lookupModelPricingInfo(model, "gemini", { atMs: boundary }).rates,
        GEMINI_SCHEDULED_FIXTURE.after,
        `${model} after`
      );
    }
  });

  it("returns unknown for unlisted models, unrecognized variants and third-party-priced IDs", () => {
    for (const { model, provider } of MUST_BE_UNKNOWN) {
      const info = lookupModelPricingInfo(model, provider);
      expect(info.known, `${model || "(empty)"} should be unknown`).toBe(false);
      expect(info.tier).toBe("unknown");
      expect(info.family).toBeNull();
      expect(info.rates.inputPer1M).toBe(0);
      const est = estimateCost(model, {
        inputTokens: 10_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100,
        totalPromptTokens: 10_000,
      }, 0, { provider });
      expect(est.pricingKnown).toBe(false);
      expect(est.costUsd).toBe(0);
    }
  });
});

describe("estimateCost with dated rates", () => {
  it("prices Claude Sonnet 4.5 components exactly", () => {
    const res = estimateCost("claude-sonnet-4-5", {
      inputTokens: 1_000,
      cacheReadTokens: 90_000,
      cacheWriteTokens: 9_000,
      outputTokens: 500,
      totalPromptTokens: 100_000,
    });
    // $3 input, $0.30 read, $3.75 5m write, $15 output
    expect(res.inputCostUsd).toBeCloseTo(0.003, 10);
    expect(res.cacheReadCostUsd).toBeCloseTo(0.027, 10);
    expect(res.cacheWriteCostUsd).toBeCloseTo(0.03375, 10);
    expect(res.outputCostUsd).toBeCloseTo(0.0075, 10);
    expect(res.costUsd).toBeCloseTo(0.07125, 10);
    expect(res.cacheHitRate).toBeCloseTo(0.9, 10);
    expect(res.wastedUsd).toBe(0);
    expect(res.pricingKnown).toBe(true);
    expect(res.pricingFamily).toBe("anthropic/claude-sonnet-4-5");
    expect(res.pricingTier).toBe("standard");
    expect(res.uncertain).toBe(false);
  });

  it("computes exact waste when a cacheable prefix misses completely", () => {
    const res = estimateCost(
      "claude-sonnet-4-5",
      { inputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 200, totalPromptTokens: 100_000 },
      90_000
    );
    expect(res.costUsd).toBeCloseTo(0.303, 10);
    // 90k * ($3 - $0.30) / 1M
    expect(res.wastedUsd).toBeCloseTo(0.243, 10);
  });

  it("bills Claude Fable 5.2 cache reads at 0.025x base input", () => {
    const res = estimateCost("claude-fable-5-2", {
      inputTokens: 0,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 0,
      outputTokens: 0,
      totalPromptTokens: 1_000_000,
    });
    expect(res.cacheReadCostUsd).toBeCloseTo(0.2, 10);
    expect(res.costUsd).toBeCloseTo(0.2, 10);
  });

  it("prices a Claude Haiku 5.5 request over 100K prompt tokens entirely at the long-prompt rates", () => {
    const res = estimateCost("claude-haiku-5-5", {
      inputTokens: 10_000,
      cacheReadTokens: 140_000,
      cacheWriteTokens: 0,
      outputTokens: 1_000,
      totalPromptTokens: 150_000,
    });
    expect(res.pricingTier).toBe("long-context");
    expect(res.inputCostUsd).toBeCloseTo(0.005, 10);
    expect(res.cacheReadCostUsd).toBeCloseTo(0.007, 10);
    expect(res.outputCostUsd).toBeCloseTo(0.0025, 10);
    expect(res.costUsd).toBeCloseTo(0.0145, 10);
  });

  it("prices GPT-6.2 Sol at short rates up to 272K input tokens and long rates above", () => {
    const short = estimateCost("gpt-6.2-sol", {
      inputTokens: 272_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000,
      totalPromptTokens: 272_000,
    });
    expect(short.pricingTier).toBe("standard");
    expect(short.costUsd).toBeCloseTo(0.554, 10);

    const long = estimateCost("gpt-6.2-sol", {
      inputTokens: 300_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000,
      totalPromptTokens: 300_000,
    });
    expect(long.pricingTier).toBe("long-context");
    expect(long.inputCostUsd).toBeCloseTo(1.2, 10);
    expect(long.outputCostUsd).toBeCloseTo(0.015, 10);
    expect(long.costUsd).toBeCloseTo(1.215, 10);
  });

  it("prices Gemini 3.1 Pro Preview over 200K prompt tokens at the >200K rates", () => {
    const res = estimateCost(
      "gemini-3.1-pro-preview",
      { inputTokens: 50_000, cacheReadTokens: 200_000, cacheWriteTokens: 0, outputTokens: 4_000, totalPromptTokens: 250_000 },
      0,
      { provider: "gemini" }
    );
    expect(res.pricingTier).toBe("long-context");
    expect(res.inputCostUsd).toBeCloseTo(0.2, 10);
    expect(res.cacheReadCostUsd).toBeCloseTo(0.08, 10);
    expect(res.outputCostUsd).toBeCloseTo(0.072, 10);
    expect(res.costUsd).toBeCloseTo(0.352, 10);
  });

  it("returns $0 for local-openai models without NaN", () => {
    const res = estimateCost("local/qwen2.5-coder-32b", {
      inputTokens: 10_000,
      cacheReadTokens: 8_000,
      cacheWriteTokens: 0,
      outputTokens: 300,
      totalPromptTokens: 18_000,
    });
    expect(res.costUsd).toBe(0);
    expect(res.wastedUsd).toBe(0);
    expect(res.pricingKnown).toBe(true);
    expect(res.pricingTier).toBe("local");
    expect(res.cacheHitRate).toBeCloseTo(8 / 18, 4);
  });

  it("returns $0 for local/ollama/vllm prefixed cloud model names", () => {
    for (const model of ["local/gemini-3.1-pro-preview", "local/claude-sonnet-4-5", "ollama/claude-opus-5-5", "vllm/gpt-6.2-sol"]) {
      const rates = lookupModelPricing(model);
      expect(rates.inputPer1M).toBe(0);
      expect(rates.cacheReadPer1M).toBe(0);
      expect(rates.outputPer1M).toBe(0);
      const res = estimateCost(
        model,
        { inputTokens: 50_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500, totalPromptTokens: 50_000 },
        40_000
      );
      expect(res.costUsd).toBe(0);
      expect(res.wastedUsd).toBe(0);
    }
  });

  it("treats any model on the local-openai provider as known zero cost", () => {
    const info = lookupModelPricingInfo("qwen3.5-9b", "local-openai");
    expect(info.known).toBe(true);
    expect(info.tier).toBe("local");
    expect(info.rates.inputPer1M).toBe(0);
  });
});

describe("cache-write TTL split reconciliation (M11)", () => {
  // Claude Sonnet 4.5: $3.75 5m write, $6.00 1h write
  const base = { inputTokens: 1_000, cacheReadTokens: 0, outputTokens: 0, totalPromptTokens: 101_000 };

  it("bills the unreported bucket when only the 5m split is given", () => {
    const res = estimateCost("claude-sonnet-4-5", { ...base, cacheWriteTokens: 100_000, cacheWrite5mTokens: 20_000 });
    expect(res.billedCacheWrite5mTokens).toBe(20_000);
    expect(res.billedCacheWrite1hTokens).toBe(80_000);
    // 20k x 3.75 + 80k x 6.00
    expect(res.cacheWriteCostUsd).toBeCloseTo(0.555, 10);
    expect(res.uncertain).toBe(true);
    expect(res.uncertainReasons).toContain("CACHE_WRITE_SPLIT_INFERRED");
  });

  it("bills the unreported bucket when only the 1h split is given", () => {
    const res = estimateCost("claude-sonnet-4-5", { ...base, cacheWriteTokens: 100_000, cacheWrite1hTokens: 80_000 });
    expect(res.billedCacheWrite5mTokens).toBe(20_000);
    expect(res.billedCacheWrite1hTokens).toBe(80_000);
    expect(res.cacheWriteCostUsd).toBeCloseTo(0.555, 10);
    expect(res.uncertainReasons).toContain("CACHE_WRITE_SPLIT_INFERRED");
  });

  it("bills tokens the split does not explain at the 5m rate and marks them uncertain", () => {
    const res = estimateCost("claude-sonnet-4-5", {
      ...base,
      cacheWriteTokens: 100_000,
      cacheWrite5mTokens: 20_000,
      cacheWrite1hTokens: 30_000,
    });
    expect(res.billedCacheWrite5mTokens).toBe(70_000);
    expect(res.billedCacheWrite1hTokens).toBe(30_000);
    // 70k x 3.75 + 30k x 6.00
    expect(res.cacheWriteCostUsd).toBeCloseTo(0.4425, 10);
    expect(res.uncertainReasons).toContain("CACHE_WRITE_SPLIT_BELOW_TOTAL");
  });

  it("bills unexplained tokens at the 1h rate when the request asked for a 1h TTL", () => {
    const res = estimateCost(
      "claude-sonnet-4-5",
      { ...base, cacheWriteTokens: 100_000, cacheWrite5mTokens: 20_000, cacheWrite1hTokens: 30_000 },
      0,
      { ttl1h: true }
    );
    expect(res.billedCacheWrite5mTokens).toBe(20_000);
    expect(res.billedCacheWrite1hTokens).toBe(80_000);
    expect(res.cacheWriteCostUsd).toBeCloseTo(0.555, 10);
    expect(res.uncertain).toBe(true);
  });

  it("never drops split tokens that exceed the reported total", () => {
    const res = estimateCost("claude-sonnet-4-5", {
      ...base,
      cacheWriteTokens: 60_000,
      cacheWrite5mTokens: 20_000,
      cacheWrite1hTokens: 80_000,
    });
    expect(res.billedCacheWrite5mTokens).toBe(20_000);
    expect(res.billedCacheWrite1hTokens).toBe(80_000);
    expect(res.cacheWriteCostUsd).toBeCloseTo(0.555, 10);
    expect(res.uncertainReasons).toContain("CACHE_WRITE_SPLIT_ABOVE_TOTAL");
  });

  it("is certain when the split adds up to the total", () => {
    const res = estimateCost("claude-sonnet-4-5", {
      ...base,
      cacheWriteTokens: 100_000,
      cacheWrite5mTokens: 20_000,
      cacheWrite1hTokens: 80_000,
    });
    expect(res.cacheWriteCostUsd).toBeCloseTo(0.555, 10);
    expect(res.uncertain).toBe(false);
    expect(res.uncertainReasons).toEqual([]);
  });
});
