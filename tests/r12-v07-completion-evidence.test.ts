import { describe, expect, it } from "vitest";
import { createAnthropicUsageAccumulator } from "../src/providers/anthropic.js";
import { createOpenAiUsageAccumulator } from "../src/providers/openai.js";
import { parseProviderBody } from "../src/proxy/server.js";

/*
 * Neon round 6 V07: the streaming accumulators (SSE and JSON-array bodies) took weaker completion
 * evidence than the buffered classifiers:
 * - Anthropic: any `type: "message"` event was terminal, a `stop_reason: null` one included;
 * - OpenAI: any `object: "chat.completion"` was terminal whatever its finish_reason, and a choice
 *   index of -1, 99, 0.5 or null (read as 0) counted towards the n requested choices;
 * - parseProviderBody() never told a JSON-array body's accumulator how many choices were asked for.
 * Each of these recorded an unfinished response as complete.
 */

const outcome = (acc: ReturnType<typeof createOpenAiUsageAccumulator>, ...events: unknown[]) => {
  for (const e of events) acc.push(e);
  return acc.outcome();
};

describe("V07 1: an Anthropic message without a stop_reason is not terminal", () => {
  const usage = { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
  it("stop_reason null or empty", () => {
    for (const stop_reason of [null, ""]) {
      expect(outcome(createAnthropicUsageAccumulator(), { type: "message", stop_reason, content: [], usage }).terminal).toBe(false);
    }
  });
  it("a JSON-array body of one", () => {
    const parsed = parseProviderBody("anthropic", JSON.stringify([{ type: "message", stop_reason: null, content: [], usage }]));
    expect(parsed.kind === "readable" && parsed.generationStatus).toBe("unterminated");
  });
  it("content that is not a list is not a message", () => {
    expect(outcome(createAnthropicUsageAccumulator(), { type: "message", stop_reason: "end_turn", content: "x", usage }).terminal).toBe(false);
  });
  it("control: a message with a stop_reason, or message_stop, is terminal", () => {
    expect(outcome(createAnthropicUsageAccumulator(), { type: "message", stop_reason: "end_turn", content: [], usage }).terminal).toBe(true);
    expect(outcome(createAnthropicUsageAccumulator(), { type: "message_start", message: { usage } }, { type: "message_stop" }).terminal).toBe(true);
  });
});

describe("V07 2: OpenAI choices are the evidence, not the object type", () => {
  it("an unfinished chat.completion is not terminal", () => {
    expect(outcome(createOpenAiUsageAccumulator(), { object: "chat.completion", choices: [{ index: 0, finish_reason: null }] }).terminal).toBe(false);
  });
  it("bogus choice indexes do not count towards n", () => {
    for (const bad of [[-1, 99], [0, 0.5], [0, null], [1, 2]]) {
      const acc = createOpenAiUsageAccumulator();
      acc.expectChoices!(2);
      const choices = bad.map((index) => ({ index, finish_reason: "stop" }));
      expect(outcome(acc, { object: "chat.completion.chunk", choices }).terminal, JSON.stringify(bad)).toBe(false);
    }
  });
  it("a response object needs a completed status and a list output", () => {
    expect(outcome(createOpenAiUsageAccumulator(), { object: "response", status: "completed", output: "x" }).terminal).toBe(false);
  });
  it("control: finished choices, [DONE] and a completed response are terminal", () => {
    expect(outcome(createOpenAiUsageAccumulator(), { object: "chat.completion", choices: [{ index: 0, finish_reason: "stop" }] }).terminal).toBe(true);
    const two = createOpenAiUsageAccumulator();
    two.expectChoices!(2);
    expect(outcome(two, { choices: [{ index: 0, finish_reason: "stop" }] }, { choices: [{ index: 1, finish_reason: "length" }] }).terminal).toBe(true);
    // A choice with no index member is the first choice (single-choice servers omit it).
    expect(outcome(createOpenAiUsageAccumulator(), { choices: [{ finish_reason: "stop" }] }).terminal).toBe(true);
    expect(outcome(createOpenAiUsageAccumulator(), { object: "response", status: "completed", output: [] }).terminal).toBe(true);
    expect(outcome(createOpenAiUsageAccumulator(), { type: "response.completed", response: { usage: {} } }).terminal).toBe(true);
  });
});

describe("V07 3: a JSON-array body is held to the requested number of choices", () => {
  const body = JSON.stringify([{ choices: [{ index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } }]);
  it("one of two choices is unterminated", () => {
    const parsed = parseProviderBody("openai", body, "/v1/chat/completions", 2);
    expect(parsed.kind === "readable" && parsed.generationStatus).toBe("unterminated");
  });
  it("control: one of one is complete", () => {
    const parsed = parseProviderBody("openai", body, "/v1/chat/completions", 1);
    expect(parsed.kind === "readable" && parsed.generationStatus).toBe("complete");
  });
});
