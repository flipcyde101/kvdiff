import { describe, expect, it } from "vitest";
import { createOpenAiUsageAccumulator } from "../src/providers/openai.js";
import { createGeminiUsageAccumulator } from "../src/providers/gemini.js";
import { usageConflictLines } from "../src/report/measure-labels.js";
import { costMeasured } from "../src/usage.js";
import type { TokenUsage } from "../src/types.js";

/*
 * Neon round 6 V05: a live usage whose cached count is larger than the whole prompt (Gemini
 * `cachedContentTokenCount: 500` with `promptTokenCount: 100`, OpenAI `cached_tokens: 500` with
 * `prompt_tokens: 100`, llama.cpp `cache_n: 500` with `prompt_tokens: 100`) was accepted as measured:
 * the billed prompt became the 500 reads and the hit rate 100%. The offline auditor already rejects
 * it. Such a usage now records the contradiction and is unmeasured.
 */

type Acc = { push(ev: unknown): void; finish(): TokenUsage };
const finish = (acc: Acc, ...events: unknown[]) => {
  for (const e of events) acc.push(e);
  return acc.finish();
};

const expectContradiction = (u: TokenUsage) => {
  expect(u.usageAvailable).toBe(false);
  expect(u.reported?.cacheRead).toBe(false);
  expect(costMeasured(u)).toBe(false);
  expect(u.conflicts?.map((c) => c.code)).toEqual(["CACHE_READ_ABOVE_PROMPT"]);
  expect(u.conflicts?.[0]).toMatchObject({ reported: 500, used: 100 });
  expect(u.cacheReadTokens).toBeLessThanOrEqual(u.totalPromptTokens);
  expect(usageConflictLines(u)[0]).toMatch(/cache-read count above the prompt/);
};

describe("V05: cache reads above the prompt are a contradiction", () => {
  it("Gemini", () => {
    expectContradiction(
      finish(createGeminiUsageAccumulator(), { candidates: [{ finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 500, candidatesTokenCount: 20, totalTokenCount: 120 } })
    );
  });

  it("OpenAI", () => {
    expectContradiction(
      finish(createOpenAiUsageAccumulator(), { id: "c1", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 500 } } })
    );
  });

  it("llama.cpp cache_n beside a usage prompt", () => {
    expectContradiction(
      finish(createOpenAiUsageAccumulator(), { choices: [{ index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 }, timings: { prompt_n: 5, cache_n: 500, predicted_n: 20 } })
    );
  });

  it("control: reads equal to the prompt are a full hit, measured", () => {
    const g = finish(createGeminiUsageAccumulator(), { candidates: [{ finishReason: "STOP" }], usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 500, candidatesTokenCount: 20, totalTokenCount: 520 } });
    expect(g.usageAvailable).toBe(true);
    expect(g.conflicts).toBeUndefined();
    const o = finish(createOpenAiUsageAccumulator(), { object: "chat.completion", choices: [{ index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 500 } } });
    expect(o.usageAvailable).toBe(true);
    expect(o.conflicts).toBeUndefined();
    const l = finish(createOpenAiUsageAccumulator(), { timings: { prompt_n: 5, cache_n: 500, predicted_n: 20 } });
    expect(l.usageAvailable).toBe(true);
    expect(l.totalPromptTokens).toBe(505);
  });
});
