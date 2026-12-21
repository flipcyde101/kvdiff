import { describe, expect, it } from "vitest";
import { createOpenAiUsageAccumulator } from "../src/providers/openai.js";

/** Fifth review, M3: [DONE] needs evidence of the requested choice, also for a single-choice request. */

function outcome(events: unknown[], done: boolean, n?: number) {
  const acc = createOpenAiUsageAccumulator();
  if (n !== undefined) acc.expectChoices?.(n);
  for (const ev of events) acc.push(ev);
  if (done) acc.markDone();
  return acc.outcome();
}

describe("M3: a default single-choice stream", () => {
  it("only an empty-choices usage chunk, then [DONE]: no completed generation", () => {
    const usageOnly = { choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } } };
    expect(outcome([usageOnly], true).terminal).toBe(false);
  });

  it("[DONE] alone: no completed generation", () => {
    expect(outcome([], true).terminal).toBe(false);
  });

  it("choice 0 appeared, then the usage chunk and [DONE]: complete", () => {
    const chunk = { choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] };
    const usageOnly = { choices: [], usage: { prompt_tokens: 100, completion_tokens: 5 } };
    expect(outcome([chunk, usageOnly], true).terminal).toBe(true);
  });
});
