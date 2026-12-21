import { describe, expect, it } from "vitest";
import { createAnthropicUsageAccumulator } from "../src/providers/anthropic.js";
import { createOpenAiUsageAccumulator } from "../src/providers/openai.js";
import { createGeminiUsageAccumulator } from "../src/providers/gemini.js";
import type { TokenUsage } from "../src/types.js";

/*
 * Neon round 6 V04 (residual of U07): an invalid counter (negative, NaN, infinite, or not a number)
 * beside valid ones, or in a later stream chunk, was dropped as if the provider had not sent it, so
 * the earlier or neighbouring value stood as a measurement: a negative Gemini cached count read as a
 * measured 0% hit, a negative candidates count let the total invent priced output, a negative
 * OpenAI write count fell back to "writes implied", a negative Anthropic TTL bucket let the other
 * bucket decide the split. An invalid counter now makes its measurement unknown, for the rest of the
 * response. A real 0 in a later chunk is a value and is kept.
 */

type Acc = { push(ev: unknown): void; finish(): TokenUsage };
const finish = (acc: Acc, ...events: unknown[]) => {
  for (const e of events) acc.push(e);
  return acc.finish();
};
const BAD = [-500, Number.NaN, Number.POSITIVE_INFINITY, "100"];

describe("V04: Gemini", () => {
  const gemini = (meta: Record<string, unknown>) =>
    finish(createGeminiUsageAccumulator(), { candidates: [{ finishReason: "STOP" }], usageMetadata: meta });

  it.each(BAD)("cachedContentTokenCount %s: the cache read is not measured", (bad) => {
    const u = gemini({ promptTokenCount: 1_000, cachedContentTokenCount: bad, candidatesTokenCount: 100, totalTokenCount: 1_100 });
    expect(u.reported?.cacheRead).toBe(false);
    expect(u.usageAvailable).toBe(false);
  });

  it.each(BAD)("candidatesTokenCount %s: the total does not invent output", (bad) => {
    const u = gemini({ promptTokenCount: 1_000, candidatesTokenCount: bad, totalTokenCount: 1_100 });
    expect(u.reported?.output).toBe(false);
  });

  it.each(["thoughtsTokenCount", "toolUsePromptTokenCount", "totalTokenCount"])("%s -50: output is not stated", (field) => {
    const u = gemini({ promptTokenCount: 1_000, candidatesTokenCount: 100, totalTokenCount: 1_100, [field]: -50 });
    expect(u.reported?.output).toBe(false);
  });

  it("a later chunk with an invalid count invalidates the earlier valid one", () => {
    const u = finish(
      createGeminiUsageAccumulator(),
      { usageMetadata: { promptTokenCount: 1_000, cachedContentTokenCount: 500, candidatesTokenCount: 10 } },
      { candidates: [{ finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1_000, cachedContentTokenCount: -1, candidatesTokenCount: 50 } }
    );
    expect(u.usageAvailable).toBe(false);
  });

  it("control: valid counters, an omitted cached count and explicit zeros are measured", () => {
    const u = gemini({ promptTokenCount: 1_000, candidatesTokenCount: 100, thoughtsTokenCount: 0, totalTokenCount: 1_100 });
    expect(u.usageAvailable).toBe(true);
    expect(u.reported).toEqual({ prompt: true, cacheRead: true, cacheWrite: true, output: true });
    expect(u.cacheReadTokens).toBe(0);
    expect(u.outputTokens).toBe(100);
    const nulls = gemini({ promptTokenCount: 1_000, cachedContentTokenCount: null, candidatesTokenCount: 100, totalTokenCount: 1_100 });
    expect(nulls.usageAvailable).toBe(true);
  });
});

describe("V04: OpenAI and llama.cpp", () => {
  const openai = (usage: Record<string, unknown>) =>
    finish(createOpenAiUsageAccumulator(), { id: "c1", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop" }], usage });

  it.each(BAD)("cache_write_tokens %s: the write count is not stated, nor implied", (bad) => {
    const u = openai({ prompt_tokens: 1_000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: bad } });
    expect(u.reported?.cacheWrite).toBe(false);
    expect(u.cacheWriteImplied).toBeUndefined();
    expect(u.usageAvailable).toBe(false);
  });

  it("cache_write_input_tokens -500: the same", () => {
    const u = openai({ prompt_tokens: 1_000, completion_tokens: 50, cache_write_input_tokens: -500, prompt_tokens_details: { cached_tokens: 200 } });
    expect(u.reported?.cacheWrite).toBe(false);
    expect(u.usageAvailable).toBe(false);
  });

  it("an invalid prompt alias beside a valid one is not masked", () => {
    const u = openai({ prompt_tokens: 1_000, input_tokens: -1, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 0 } });
    expect(u.reported?.prompt).toBe(false);
    expect(u.usageAvailable).toBe(false);
  });

  it("an invalid output alias beside a valid one is not masked", () => {
    const u = openai({ prompt_tokens: 1_000, completion_tokens: 50, output_tokens: -1, prompt_tokens_details: { cached_tokens: 0 } });
    expect(u.reported?.output).toBe(false);
  });

  it("a later stream chunk with an invalid counter invalidates the earlier valid one", () => {
    const u = finish(
      createOpenAiUsageAccumulator(),
      { choices: [{ index: 0, delta: {} }], usage: { prompt_tokens: 1_000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 500 } } },
      { choices: [{ index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 1_000, completion_tokens: -50, prompt_tokens_details: { cached_tokens: 500 } } }
    );
    expect(u.reported?.output).toBe(false);
  });

  it("a real 0 in a later stream chunk is accepted", () => {
    const u = finish(
      createOpenAiUsageAccumulator(),
      { choices: [{ index: 0, delta: {} }], usage: { prompt_tokens: 900, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 500 } } },
      { choices: [{ index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 1_000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 0 } } }
    );
    expect(u.usageAvailable).toBe(true);
    expect(u.cacheReadTokens).toBe(0);
    expect(u.totalPromptTokens).toBe(1_000);
    const zeroPrompt = finish(
      createOpenAiUsageAccumulator(),
      { usage: { prompt_tokens: 5, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } } },
      { choices: [{ index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } } }
    );
    expect(zeroPrompt.totalPromptTokens).toBe(0);
  });

  it("llama.cpp: an invalid prompt_n or predicted_n is not used", () => {
    const u = finish(createOpenAiUsageAccumulator(), { timings: { prompt_n: -1, cache_n: 500, predicted_n: 10 } });
    expect(u.reported?.prompt).toBe(false);
    const v = finish(createOpenAiUsageAccumulator(), { timings: { prompt_n: 100, cache_n: 500, predicted_n: -3 } });
    expect(v.reported?.output).toBe(false);
  });

  it("control: valid counters with an explicit write count are measured", () => {
    const u = openai({ prompt_tokens: 1_000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 100 } });
    expect(u.usageAvailable).toBe(true);
    expect(u.reported).toEqual({ prompt: true, cacheRead: true, cacheWrite: true, output: true });
    expect(u.cacheWriteTokens).toBe(100);
    const nulls = openai({ prompt_tokens: 1_000, input_tokens: null, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: null } });
    expect(nulls.usageAvailable).toBe(true);
    expect(nulls.cacheWriteImplied).toBe(true);
  });
});

describe("V04: Anthropic", () => {
  const anthropic = (usage: Record<string, unknown>) =>
    finish(createAnthropicUsageAccumulator(), { type: "message", stop_reason: "end_turn", usage });

  it.each(BAD)("a TTL bucket %s beside a valid aggregate leaves the write split unknown", (bad) => {
    const u = anthropic({ input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 10_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: bad }, output_tokens: 50 });
    expect(u.reported?.cacheWrite).toBe(false);
    expect(u.usageAvailable).toBe(false);
  });

  it("an invalid aggregate beside two valid buckets is not hidden by them", () => {
    const u = anthropic({ input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: -1, cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 0 }, output_tokens: 50 });
    expect(u.reported?.cacheWrite).toBe(false);
    expect(u.usageAvailable).toBe(false);
  });

  it("a message_delta with an invalid counter invalidates the message_start value", () => {
    const acc = createAnthropicUsageAccumulator();
    const u = finish(
      acc,
      { type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: -50 } },
      { type: "message_stop" }
    );
    expect(u.reported?.output).toBe(false);
    const v = finish(
      createAnthropicUsageAccumulator(),
      { type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3, cache_read_input_tokens: -1 } },
      { type: "message_stop" }
    );
    expect(v.usageAvailable).toBe(false);
  });

  it("control: a valid split, and a later chunk's real 0, are measured", () => {
    const u = anthropic({ input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 10_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10_000 }, output_tokens: 50 });
    expect(u.usageAvailable).toBe(true);
    expect(u.cacheWrite1hTokens).toBe(10_000);
    const v = finish(
      createAnthropicUsageAccumulator(),
      { type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 0, output_tokens: 1 } } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3, cache_read_input_tokens: 0 } },
      { type: "message_stop" }
    );
    expect(v.usageAvailable).toBe(true);
    expect(v.cacheReadTokens).toBe(0);
  });
});
