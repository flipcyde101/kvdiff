import { describe, expect, it } from "vitest";
import { createAnthropicUsageAccumulator } from "../src/providers/anthropic.js";
import { createOpenAiUsageAccumulator } from "../src/providers/openai.js";
import { createGeminiUsageAccumulator } from "../src/providers/gemini.js";

/**
 * Neon U07: a live response's token counters are counts only when they are finite and not below
 * zero. A gateway reporting `cache_read_input_tokens: -500` (or NaN) was a measured turn with -500
 * reads, summed into the session's weighted hit rate. Such a field is unreported, as the offline
 * auditor already treats it (T06), so the turn is not measured. And a Gemini total that cannot hold
 * the prompt and thoughts without a candidates count is unexplained, as it is with one.
 */

const finish = (acc: { push(ev: unknown): void; finish(): import("../src/types.js").TokenUsage }, ...events: unknown[]) => {
  for (const e of events) acc.push(e);
  return acc.finish();
};

describe("U07: Anthropic", () => {
  it.each([-500, Number.NaN, Number.POSITIVE_INFINITY])("cache_read_input_tokens %s: not measured", (bad) => {
    const u = finish(createAnthropicUsageAccumulator(), { type: "message", usage: { input_tokens: 1_000, cache_read_input_tokens: bad, cache_creation_input_tokens: 0, output_tokens: 50 } });
    expect(u.usageAvailable).toBe(false);
    expect(Number.isFinite(u.totalPromptTokens) && u.totalPromptTokens >= 0).toBe(true);
    expect(u.cacheReadTokens).toBeGreaterThanOrEqual(0);
  });

  it("a negative write bucket is no bucket", () => {
    const u = finish(createAnthropicUsageAccumulator(), { type: "message", usage: { input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: -5, ephemeral_1h_input_tokens: 10 }, output_tokens: 1 } });
    expect(u.usageAvailable).toBe(false);
  });

  it("control: valid counters, zeros included, are measured", () => {
    const u = finish(createAnthropicUsageAccumulator(), { type: "message", usage: { input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 } });
    expect(u.usageAvailable).toBe(true);
    expect(u.totalPromptTokens).toBe(1_000);
  });
});

describe("U07: OpenAI and llama.cpp", () => {
  it("a negative prompt count is no prompt count", () => {
    const u = finish(createOpenAiUsageAccumulator(), { usage: { prompt_tokens: -100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } } });
    expect(u.usageAvailable).toBe(false);
  });

  it("a negative cached count is no cached count", () => {
    const u = finish(createOpenAiUsageAccumulator(), { usage: { prompt_tokens: 1_000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: -5 } } });
    expect(u.usageAvailable).toBe(false);
  });

  it("llama.cpp: a negative cache_n is no cache count", () => {
    const u = finish(createOpenAiUsageAccumulator(), { timings: { prompt_n: 1_000, cache_n: -500, predicted_n: 10 } });
    expect(u.usageAvailable).toBe(false);
    expect(u.totalPromptTokens).toBeGreaterThanOrEqual(0);
  });

  it("control: llama.cpp with valid timings is measured", () => {
    const u = finish(createOpenAiUsageAccumulator(), { timings: { prompt_n: 1_000, cache_n: 500, predicted_n: 10 } });
    expect(u.usageAvailable).toBe(true);
    expect(u.totalPromptTokens).toBe(1_500);
  });
});

describe("U07: Gemini", () => {
  it("a negative prompt count is no prompt count", () => {
    const u = finish(createGeminiUsageAccumulator(), { usageMetadata: { promptTokenCount: -100, candidatesTokenCount: 5 } });
    expect(u.usageAvailable).toBe(false);
  });

  it("no candidates count, and a total below prompt plus thoughts: output unexplained", () => {
    const u = finish(createGeminiUsageAccumulator(), { usageMetadata: { promptTokenCount: 1_000, thoughtsTokenCount: 200, totalTokenCount: 500 } });
    expect(u.reported?.output).toBe(false);
    expect(u.conflicts?.map((c) => c.code)).toContain("TOTAL_TOKENS_UNEXPLAINED");
  });

  it("control: no candidates count, and a total that holds prompt and thoughts: output is what it leaves", () => {
    const u = finish(createGeminiUsageAccumulator(), { usageMetadata: { promptTokenCount: 1_000, thoughtsTokenCount: 200, totalTokenCount: 1_250 } });
    expect(u.reported?.output).toBe(true);
    expect(u.outputTokens).toBe(250);
  });
});
