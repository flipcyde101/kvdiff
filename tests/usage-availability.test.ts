import { describe, it, expect } from "vitest";
import { parseAnthropicUsage } from "../src/providers/anthropic.js";
import { parseOpenAiUsage } from "../src/providers/openai.js";
import { parseGeminiUsage } from "../src/providers/gemini.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { cacheMeasured, costMeasured, missingCounters, usageCounters } from "../src/usage.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";

const ALL = { prompt: true, cacheRead: true, cacheWrite: true, output: true };

function prevTurn(usage: Partial<TokenUsage> = {}): TurnRecord {
  return {
    id: 1,
    sessionId: "s",
    turnIndex: 1,
    timestampMs: 1_000,
    provider: "openai",
    endpoint: "/v1/chat/completions",
    model: "gpt-5.4",
    statusCode: 200,
    latencyMs: 10,
    healed: false,
    healChanges: [],
    usage: {
      inputTokens: 10_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      totalPromptTokens: 10_000,
      ...usage,
    },
    costUsd: 0.01,
    diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
    rawRequestBody: JSON.stringify({ model: "gpt-5.4", messages: [{ role: "user", content: "a" }] }),
  };
}

describe("M4: usage counters are tracked one by one", () => {
  it("OpenAI: complete chat usage reports every counter", () => {
    const u = parseOpenAiUsage({
      usage: { prompt_tokens: 2_000, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 1_024 } },
    });
    expect(u.reported).toEqual(ALL);
    expect(u.usageAvailable).toBe(true);
    expect(cacheMeasured(u)).toBe(true);
    expect(costMeasured(u)).toBe(true);
  });

  it("OpenAI: output-only usage is not a measured zero prompt", () => {
    const u = parseOpenAiUsage({ usage: { completion_tokens: 40 } });
    expect(u.reported).toEqual({ prompt: false, cacheRead: false, cacheWrite: true, output: true });
    expect(u.usageAvailable).toBe(false);
    expect(missingCounters(u)).toEqual(["prompt", "cacheRead"]);
  });

  it("OpenAI-compatible usage without cached_tokens leaves cache reads unknown", () => {
    const u = parseOpenAiUsage({ usage: { prompt_tokens: 5_000, completion_tokens: 20 } });
    expect(u.reported?.prompt).toBe(true);
    expect(u.reported?.cacheRead).toBe(false);
    expect(u.usageAvailable).toBe(false);
    expect(costMeasured(u)).toBe(false);
  });

  it("llama.cpp prompt_n without a total or cache_n does not invent a prompt size", () => {
    const u = parseOpenAiUsage({ timings: { prompt_n: 120, prompt_ms: 40 } });
    expect(u.reported?.prompt).toBe(false);
    expect(u.usageAvailable).toBe(false);
    expect(u.promptEvalTokens).toBe(120);
  });

  it("llama.cpp prompt_n plus cache_n is a complete prompt measurement", () => {
    const u = parseOpenAiUsage({ usage: { completion_tokens: 8 }, timings: { prompt_n: 100, cache_n: 900 } });
    expect(u.reported).toEqual(ALL);
    expect(u.totalPromptTokens).toBe(1_000);
    expect(u.cacheReadTokens).toBe(900);
  });

  it("Gemini: an empty usageMetadata reports nothing", () => {
    const u = parseGeminiUsage({ usageMetadata: {} });
    expect(u.reported).toEqual({ prompt: false, cacheRead: false, cacheWrite: true, output: false });
    expect(u.usageAvailable).toBe(false);
  });

  it("Gemini: a prompt count without cachedContentTokenCount is a measured zero-read miss", () => {
    // Gemini omits cachedContentTokenCount when nothing was served from cache.
    const u = parseGeminiUsage({ usageMetadata: { promptTokenCount: 8_000, candidatesTokenCount: 12 } });
    expect(u.reported).toEqual(ALL);
    expect(u.cacheReadTokens).toBe(0);
    expect(u.usageAvailable).toBe(true);
  });

  it("Gemini: output is derived from totalTokenCount when candidates are not listed", () => {
    const u = parseGeminiUsage({ usageMetadata: { promptTokenCount: 8_000, totalTokenCount: 8_000 } });
    expect(u.reported?.output).toBe(true);
    expect(u.outputTokens).toBe(0);
    const v = parseGeminiUsage({ usageMetadata: { promptTokenCount: 8_000 } });
    expect(v.reported?.output).toBe(false);
    expect(costMeasured(v)).toBe(false);
    expect(cacheMeasured(v)).toBe(true);
  });

  it("Anthropic: complete usage reports every counter", () => {
    const u = parseAnthropicUsage({
      usage: { input_tokens: 10, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 0, output_tokens: 7 },
    });
    expect(u.reported).toEqual(ALL);
    expect(u.usageAvailable).toBe(true);
  });

  it("Anthropic: usage without cache counters cannot measure a hit rate", () => {
    const u = parseAnthropicUsage({ usage: { input_tokens: 10, output_tokens: 7 } });
    expect(u.reported).toEqual({ prompt: true, cacheRead: false, cacheWrite: false, output: true });
    expect(u.usageAvailable).toBe(false);
  });

  it("Anthropic: a stream with only message_delta output is not a measured prompt", () => {
    const u = parseAnthropicUsage([{ type: "message_delta", usage: { output_tokens: 99 } }]);
    expect(u.reported).toEqual({ prompt: false, cacheRead: false, cacheWrite: false, output: true });
    expect(u.usageAvailable).toBe(false);
  });

  it("legacy usage without per-counter flags falls back to usageAvailable", () => {
    expect(usageCounters({ inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 1 })).toEqual(ALL);
    expect(
      cacheMeasured({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalPromptTokens: 0, usageAvailable: false })
    ).toBe(false);
  });
});

describe("M4: diagnosis never reads a miss from counters that were not reported", () => {
  const currBody = Buffer.from(
    JSON.stringify({ model: "gpt-5.4", messages: [{ role: "user", content: "a" }, { role: "user", content: "b" }] })
  );

  it("output-only usage becomes USAGE_UNAVAILABLE with no hit rate and no dollars", () => {
    const usage = parseOpenAiUsage({ usage: { completion_tokens: 40 } });
    const d = diagnoseCacheBreak({
      provider: "openai",
      prevTurn: prevTurn(),
      currBody,
      currModel: "gpt-5.4",
      currTimestampMs: 2_000,
      currUsage: usage,
    });
    expect(d.kind).toBe("USAGE_UNAVAILABLE");
    expect(d.cacheHitRate).toBeNull();
    expect(d.wastedUsd).toBeNull();
    expect(d.wastedTokens).toBe(0);
    expect(d.summary).toMatch(/prompt/);
    expect(d.summary).toMatch(/cache-read/);
  });

  it("a prompt without a cache-read counter is not diagnosed as a miss", () => {
    const usage = parseOpenAiUsage({ usage: { prompt_tokens: 10_500, completion_tokens: 20 } });
    const d = diagnoseCacheBreak({
      provider: "openai",
      prevTurn: prevTurn(),
      currBody,
      currModel: "gpt-5.4",
      currTimestampMs: 2_000,
      currUsage: usage,
    });
    expect(d.kind).toBe("USAGE_UNAVAILABLE");
    expect(d.cacheHitRate).toBeNull();
  });

  it("a complete measurement is still diagnosed normally", () => {
    const usage = parseOpenAiUsage({
      usage: { prompt_tokens: 10_500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 } },
    });
    const d = diagnoseCacheBreak({
      provider: "openai",
      prevTurn: prevTurn(),
      currBody,
      currModel: "gpt-5.4",
      currTimestampMs: 2_000,
      currUsage: usage,
    });
    expect(d.kind).not.toBe("USAGE_UNAVAILABLE");
    expect(d.cacheHitRate).toBe(0);
    expect(d.wastedTokens).toBe(10_000);
  });
});
