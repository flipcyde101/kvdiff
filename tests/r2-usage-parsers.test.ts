import { describe, expect, it } from "vitest";
import { createAnthropicUsageAccumulator, parseAnthropicUsage } from "../src/providers/anthropic.js";
import { createOpenAiUsageAccumulator, parseOpenAiUsage } from "../src/providers/openai.js";
import { parseGeminiUsage } from "../src/providers/gemini.js";
import { costStatusFor } from "../src/pricing.js";

describe("M4: one Anthropic TTL bucket without the aggregate is not complete write usage", () => {
  it("leaves the cache-write counter unreported when only the 5m bucket arrived", () => {
    const u = parseAnthropicUsage({
      type: "message",
      usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 500 }, output_tokens: 5 },
    });
    expect(u.reported?.cacheWrite).toBe(false);
    expect(u.usageAvailable).toBe(false);
    expect(costStatusFor("claude-sonnet-4-5", "anthropic", u)).toBe("unmeasured");
  });

  it("accepts both buckets without the aggregate, or the aggregate alone", () => {
    const both = parseAnthropicUsage({
      type: "message",
      usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 500, ephemeral_1h_input_tokens: 0 }, output_tokens: 5 },
    });
    expect(both.reported?.cacheWrite).toBe(true);
    expect(both.cacheWriteTokens).toBe(500);
    const agg = parseAnthropicUsage({ type: "message", usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 7, output_tokens: 1 } });
    expect(agg.reported?.cacheWrite).toBe(true);
    expect(agg.cacheWriteTokens).toBe(7);
  });
});

describe("M3: OpenAI-compatible terminal detection", () => {
  it("a streamed text_completion chunk is not terminal until its choice finishes", () => {
    const acc = createOpenAiUsageAccumulator();
    acc.push({ object: "text_completion", choices: [{ index: 0, text: "he", finish_reason: null }] });
    expect(acc.outcome().terminal).toBe(false);
    acc.push({ object: "text_completion", choices: [{ index: 0, text: "llo", finish_reason: "stop" }] });
    expect(acc.outcome().terminal).toBe(true);
  });

  it("a multi-choice stream is terminal only when every choice has finished", () => {
    const acc = createOpenAiUsageAccumulator();
    acc.push({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "a" } }, { index: 1, delta: { content: "b" } }] });
    acc.push({ object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    expect(acc.outcome().terminal).toBe(false);
    acc.push({ object: "chat.completion.chunk", choices: [{ index: 1, delta: {}, finish_reason: "length" }] });
    expect(acc.outcome().terminal).toBe(true);
  });

  it("a whole non-streaming body still ends cleanly", () => {
    const acc = createOpenAiUsageAccumulator();
    acc.push({ object: "text_completion", choices: [{ index: 0, text: "x", finish_reason: "stop" }, { index: 1, text: "y", finish_reason: "stop" }] });
    expect(acc.outcome().terminal).toBe(true);
    const chat = createOpenAiUsageAccumulator();
    chat.push({ object: "chat.completion", choices: [{ index: 0, message: { content: "x" }, finish_reason: "stop" }] });
    expect(chat.outcome().terminal).toBe(true);
  });
});

describe("N09: llama.cpp cumulative timings", () => {
  it("keeps the last cumulative predicted_n, not the first", () => {
    const u = parseOpenAiUsage([
      { choices: [{ index: 0, delta: { content: "a" } }], timings: { prompt_n: 10, cache_n: 90, prompt_ms: 5, predicted_n: 1 } },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], timings: { prompt_n: 10, cache_n: 90, prompt_ms: 5, predicted_n: 120 } },
    ]);
    expect(u.outputTokens).toBe(120);
    expect(u.reported?.output).toBe(true);
  });

  it("explicit completion usage wins over timings", () => {
    const u = parseOpenAiUsage([
      { timings: { prompt_n: 10, cache_n: 90, predicted_n: 3 } },
      { usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 90 } }, timings: { predicted_n: 4 } },
    ]);
    expect(u.outputTokens).toBe(50);
  });
});

describe("N06: OpenAI cache-write accounting", () => {
  it("marks writes as implied when the usage has no write count", () => {
    const u = parseOpenAiUsage({ usage: { prompt_tokens: 2_000, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } } });
    expect(u.cacheWriteImplied).toBe(true);
    expect(u.cacheWriteTokens).toBe(0);
  });

  it("reads an explicit cache-write count out of the prompt tokens", () => {
    const u = parseOpenAiUsage({
      usage: { input_tokens: 2_000, output_tokens: 5, input_tokens_details: { cached_tokens: 500, cache_write_tokens: 1_200 } },
    });
    expect(u.cacheWriteImplied).toBeUndefined();
    expect(u.cacheWriteTokens).toBe(1_200);
    expect(u.cacheReadTokens).toBe(500);
    expect(u.inputTokens).toBe(300);
    expect(u.totalPromptTokens).toBe(2_000);
  });
});

describe("N08: Gemini tool-use and partial output counters", () => {
  it("keeps tool-use prompt tokens as their own category and derives output from the total", () => {
    const u = parseGeminiUsage({ usageMetadata: { promptTokenCount: 8_000, toolUsePromptTokenCount: 1_000, totalTokenCount: 9_100 } });
    expect(u.toolUsePromptTokens).toBe(1_000);
    expect(u.outputTokens).toBe(100);
    expect(u.totalPromptTokens).toBe(8_000);
    expect(u.cacheWriteImplied).toBe(true);
  });

  it("reconciles a thoughts-only counter against an available total", () => {
    const u = parseGeminiUsage({ usageMetadata: { promptTokenCount: 1_000, thoughtsTokenCount: 50, totalTokenCount: 1_300 } });
    expect(u.outputTokens).toBe(300);
    expect(u.reported?.output).toBe(true);
    expect(u.reasoningTokens).toBe(50);
  });

  it("leaves output unreported when only thoughts arrived and there is no total", () => {
    const u = parseGeminiUsage({ usageMetadata: { promptTokenCount: 1_000, thoughtsTokenCount: 50 } });
    expect(u.reported?.output).toBe(false);
  });

  it("still sums candidates and thoughts when both are reported", () => {
    const u = parseGeminiUsage({ usageMetadata: { promptTokenCount: 1_000, candidatesTokenCount: 200, thoughtsTokenCount: 50, totalTokenCount: 1_250 } });
    expect(u.outputTokens).toBe(250);
  });
});

describe("Anthropic accumulator outcome is unchanged", () => {
  it("message_stop ends the stream", () => {
    const acc = createAnthropicUsageAccumulator();
    acc.push({ type: "message_stop" });
    expect(acc.outcome().terminal).toBe(true);
  });
});

describe("R11 / M3 / N08 (third review): contradictory or incomplete provider counters", () => {
  it("R11: explicit OpenAI writes above the prompt left after reads are a recorded conflict, never an exact price", () => {
    const u = parseOpenAiUsage({
      usage: { input_tokens: 2_000, output_tokens: 5, input_tokens_details: { cached_tokens: 1_500, cache_write_tokens: 1_200 } },
    });
    expect(u.cacheWriteTokens).toBe(500);
    expect(u.conflicts).toEqual([{ code: "CACHE_WRITE_ABOVE_PROMPT", reported: 1_200, used: 500 }]);
    expect(u.reported?.cacheWrite).toBe(false);
    expect(costStatusFor("gpt-5.4", "openai", u)).toBe("unmeasured");
    // Consistent explicit writes stay measured.
    const ok = parseOpenAiUsage({ usage: { input_tokens: 2_000, output_tokens: 5, input_tokens_details: { cached_tokens: 500, cache_write_tokens: 1_200 } } });
    expect(ok.conflicts).toBeUndefined();
    expect(costStatusFor("gpt-5.4", "openai", ok)).toBe("priced");
  });

  it("M3: an n=2 stream is not complete when choice 1 never appeared", () => {
    const acc = createOpenAiUsageAccumulator();
    acc.expectChoices?.(2);
    acc.push({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "a" }, finish_reason: null }] });
    acc.push({ object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    expect(acc.outcome().terminal).toBe(false);
    acc.push({ object: "chat.completion.chunk", choices: [{ index: 1, delta: {}, finish_reason: "stop" }] });
    expect(acc.outcome().terminal).toBe(true);
  });

  it("N08: Gemini candidates without thoughts and a larger total do not report complete output", () => {
    const u = parseGeminiUsage({ usageMetadata: { promptTokenCount: 1_000, candidatesTokenCount: 200, totalTokenCount: 1_300 } });
    expect(u.reported?.output).toBe(false);
    expect(u.conflicts).toEqual([{ code: "TOTAL_TOKENS_UNEXPLAINED", reported: 1_300, used: 1_200 }]);
    expect(costStatusFor("gemini-2.5-pro", "gemini", u)).toBe("unmeasured");
    const consistent = parseGeminiUsage({ usageMetadata: { promptTokenCount: 1_000, candidatesTokenCount: 200, totalTokenCount: 1_200 } });
    expect(consistent.conflicts).toBeUndefined();
  });
});
