import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { estimateCost, lookupModelPricingInfo } from "../src/pricing.js";
import type { TokenUsage } from "../src/types.js";

const usage = (u: Partial<TokenUsage>): TokenUsage => ({
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  totalPromptTokens: 0,
  ...u,
});

describe("H9: pricing lookup refuses impossible snapshots and provider mismatches", () => {
  it("prices listed Astra models only: an unlisted variant never borrows a rate", () => {
    expect(lookupModelPricingInfo("gpt-6.2-astra", "openai").known).toBe(true);
    expect(lookupModelPricingInfo("gpt-6.3-astra", "openai").known).toBe(true);
    expect(lookupModelPricingInfo("gpt-6.1-astra", "openai").known).toBe(false);
  });

  it("rejects snapshot suffixes that are not calendar dates", () => {
    for (const model of ["gpt-4o-9999-99-99", "gpt-4o-2024-02-30", "gpt-4o-2024-13-01", "claude-sonnet-4-5-20251399", "claude-sonnet-4-5-20250231"]) {
      expect(lookupModelPricingInfo(model).known, model).toBe(false);
    }
    expect(lookupModelPricingInfo("gpt-4o-2024-08-06").known).toBe(true);
    expect(lookupModelPricingInfo("gpt-4o-2024-02-29").known).toBe(true);
    expect(lookupModelPricingInfo("claude-sonnet-4-5-20250929").known).toBe(true);
  });

  it("does not price a model under another provider's endpoint (gateways bill their own rates)", () => {
    expect(lookupModelPricingInfo("claude-sonnet-4-5", "openai").known).toBe(false);
    expect(lookupModelPricingInfo("gpt-4o", "anthropic").known).toBe(false);
    expect(lookupModelPricingInfo("gemini-4-neon", "openai").known).toBe(false);
    expect(lookupModelPricingInfo("claude-sonnet-4-5", "anthropic").known).toBe(true);
    expect(lookupModelPricingInfo("gemini-4-neon", "gemini").known).toBe(true);
    expect(lookupModelPricingInfo("gpt-4o").known).toBe(true);
  });
});

describe("N05: the context tier is chosen from the billed prompt, after reconciling cache writes", () => {
  it("bills the review's Haiku 5.5 example at long-context rates and flags the tier", () => {
    const est = estimateCost(
      "claude-haiku-5-5",
      usage({
        inputTokens: 1_000,
        cacheWriteTokens: 60_000,
        cacheWrite5mTokens: 20_000,
        cacheWrite1hTokens: 80_000,
        totalPromptTokens: 61_000,
      }),
      0,
      { provider: "anthropic" }
    );
    expect(est.billedPromptTokens).toBe(101_000);
    expect(est.pricingTier).toBe("long-context");
    expect(est.costUsd).toBeCloseTo((1_000 * 0.5 + 20_000 * 0.625 + 80_000 * 1) / 1e6, 12);
    expect(est.uncertainReasons).toEqual(expect.arrayContaining(["CACHE_WRITE_SPLIT_ABOVE_TOTAL", "CONTEXT_TIER_INDETERMINATE"]));
    expect(est.uncertain).toBe(true);
  });

  it("keeps the standard tier and no tier flag when the counters agree", () => {
    const est = estimateCost(
      "claude-haiku-5-5",
      usage({ inputTokens: 1_000, cacheWriteTokens: 60_000, cacheWrite5mTokens: 60_000, cacheWrite1hTokens: 0, totalPromptTokens: 61_000 }),
      0,
      { provider: "anthropic" }
    );
    expect(est.pricingTier).toBe("standard");
    expect(est.uncertain).toBe(false);
    expect(est.billedPromptTokens).toBe(61_000);
  });
});

describe("N06 / N07: cache-write premiums the usage cannot show, and dated write rates", () => {
  it("flags an OpenAI turn whose model bills a cache-write premium the usage did not report", () => {
    const u = usage({ inputTokens: 5_000, totalPromptTokens: 5_000, outputTokens: 10, cacheWriteImplied: true });
    const premium = estimateCost("gpt-6.3-astra", u, 0, { provider: "openai" });
    expect(premium.uncertainReasons).toContain("CACHE_WRITE_UNREPORTED");
    const plain = estimateCost("gpt-5.4", u, 0, { provider: "openai" });
    expect(plain.uncertain).toBe(false);
  });

  it("bills Gemini 4 cache writes at 1.25x input from 2027-01-12 (UTC), by request time", () => {
    const boundary = Date.parse("2027-01-12T00:00:00Z");
    for (const [model, input] of [["gemini-4-carbon", 4], ["gemini-4-neon", 3], ["gemini-4-hydrogen", 1.5]] as const) {
      const before = lookupModelPricingInfo(model, "gemini", { atMs: boundary - 1 }).rates;
      const after = lookupModelPricingInfo(model, "gemini", { atMs: boundary }).rates;
      expect(before.cacheWritePer1M, model).toBe(input);
      expect(after.cacheWritePer1M, model).toBe(input * 1.25);
      expect(after.inputPer1M, model).toBe(input);
    }
    // Gemini reports no cache-write counter, so after the change the premium is an unreported component.
    const u = usage({ inputTokens: 5_000, totalPromptTokens: 5_000, cacheWriteImplied: true });
    expect(estimateCost("gemini-4-neon", u, 0, { provider: "gemini", atMs: boundary - 1 }).uncertain).toBe(false);
    expect(estimateCost("gemini-4-neon", u, 0, { provider: "gemini", atMs: boundary }).uncertainReasons).toContain("CACHE_WRITE_UNREPORTED");
  });

  it("prices Gemini tool-use prompt tokens as uncached input", () => {
    const est = estimateCost("gemini-4-neon", usage({ inputTokens: 8_000, totalPromptTokens: 8_000, toolUsePromptTokens: 1_000, outputTokens: 100 }), 0, {
      provider: "gemini",
      atMs: Date.parse("2026-12-20T00:00:00Z"),
    });
    expect(est.inputCostUsd).toBeCloseTo((9_000 * 3) / 1e6, 12);
    expect(est.costUsd).toBeCloseTo((9_000 * 3 + 100 * 15) / 1e6, 12);
  });
});

describe("N07: estimates use the rate in force when the request started", () => {
  const boundary = Date.parse("2027-01-01T00:00:00Z"); // Gemini 3.8 Flash doubles its price
  const body = (text: string) => JSON.stringify({ contents: [{ role: "user", parts: [{ text }] }] });
  const u = usage({ inputTokens: 10_000, totalPromptTokens: 10_000, outputTokens: 100, cacheWriteImplied: true });
  // kvdiff processes the turn after the change took effect.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(boundary + 10_000);
  });
  afterEach(() => vi.useRealTimers());

  it("diagnoses a request that started before the change and finished after it at the old rate", async () => {
    const { diagnoseCacheBreak } = await import("../src/diff/diagnose.js");
    const prevTurn = {
      id: 1, sessionId: "s", turnIndex: 1, timestampMs: boundary - 60_000, requestStartedMs: boundary - 61_000,
      provider: "gemini" as const, endpoint: "/v1beta/models/gemini-3.8-flash:generateContent", model: "gemini-3.8-flash",
      statusCode: 200, latencyMs: 1_000, healed: false, healChanges: [], costUsd: 0, rawRequestBody: body("a"),
      usage: usage({ inputTokens: 10_000, totalPromptTokens: 10_000, outputTokens: 1 }),
      diagnosis: { kind: "FIRST_TURN" as const, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
    };
    const d = diagnoseCacheBreak({
      provider: "gemini",
      prevTurn,
      currBody: Buffer.from(body("b")),
      currModel: "gemini-3.8-flash",
      currTimestampMs: boundary + 5_000,
      currRequestStartMs: boundary - 5_000,
      currUsage: u,
    });
    expect(d.wastedTokens).toBe(10_000);
    expect(d.wastedUsd).toBeCloseTo((10_000 * (0.75 - 0.075)) / 1e6, 12);
  });

  it("persists cost components priced at the request start", async () => {
    const { KvStore } = await import("../src/store.js");
    const store = new KvStore(":memory:");
    const saved = store.recordTurn({
      sessionId: "g", turnIndex: 1, timestampMs: boundary + 5_000, requestStartedMs: boundary - 5_000,
      provider: "gemini", endpoint: "/v1beta/models/gemini-3.8-flash:generateContent", model: "gemini-3.8-flash",
      statusCode: 200, latencyMs: 10_000, healed: false, healChanges: [], usage: u, costUsd: null,
      diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
      rawRequestBody: body("a"),
    });
    const expected = (10_000 * 0.75 + 100 * 3.75) / 1e6;
    expect(saved.costUsd).toBeCloseTo(expected, 12);
    const s = store.getSessionSummary("g")!;
    expect(s.knownCostUsd).toBeCloseTo(expected, 12);
    expect(s.uncachedInputCostUsd).toBeCloseTo((10_000 * 0.75) / 1e6, 12);
    store.close();
  });
});
