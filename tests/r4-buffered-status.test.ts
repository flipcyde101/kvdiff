import { describe, expect, it } from "vitest";
import { parseProviderBody } from "../src/proxy/server.js";

/*
 * M3 (round 4): a buffered body is a completed generation only with provider-specific completion
 * evidence for the recognized operation. Explicit nonterminal states win; generic fields such as
 * `status`, `type` or `object` are not evidence. A minimal usage-only body still counts when its
 * counters are really there.
 */
type Provider = Parameters<typeof parseProviderBody>[0];
const status = (provider: Provider, route: string | undefined, body: unknown) => {
  const out = parseProviderBody(provider, JSON.stringify(body), route);
  return out.kind === "readable" ? out.generationStatus : "malformed";
};

describe("M3: generic acknowledgements are not completed generations", () => {
  it("the review's gateway acknowledgements", () => {
    for (const route of ["/v1/chat/completions", "/v1/responses", undefined]) {
      expect(status("openai", route, { id: "job-1", status: "queued" }), String(route)).toBe("unterminated");
      expect(status("openai", route, { type: "ack" }), String(route)).toBe("unterminated");
    }
    expect(status("anthropic", "/v1/messages", { type: "ack" })).toBe("unterminated");
    expect(status("anthropic", "/v1/messages", { id: "job-1", status: "queued" })).toBe("unterminated");
    expect(status("openai", "/v1/chat/completions", { object: "chat.completion" })).toBe("unterminated");
  });

  it("an explicit nonterminal state wins over usage", () => {
    const usage = { prompt_tokens: 10, completion_tokens: 1 };
    expect(status("openai", "/v1/chat/completions", { id: "c", status: "in_progress", usage })).toBe("unterminated");
    expect(status("openai", "/v1/chat/completions", { choices: [{ index: 0, finish_reason: null }], usage })).toBe("unterminated");
    expect(status("local-openai", "/completion", { content: "x", stop: false, tokens_evaluated: 3 })).toBe("unterminated");
  });

  it("choices need terminal evidence", () => {
    expect(status("openai", "/v1/chat/completions", { choices: [{ index: 0, message: { role: "assistant", content: "x" } }] })).toBe("unterminated");
    expect(status("openai", "/v1/chat/completions", { choices: [{ index: 0, finish_reason: "stop" }] })).toBe("complete");
    expect(status("openai", "/v1/chat/completions", { choices: [{ index: 0, finish_reason: "stop" }, { index: 1 }] })).toBe("unterminated");
  });

  it("provider evidence and real counters still count", () => {
    expect(status("openai", "/v1/chat/completions", { usage: { prompt_tokens: 10, completion_tokens: 2 } })).toBe("complete");
    expect(status("openai", undefined, { usage: { prompt_tokens: 10, completion_tokens: 2 } })).toBe("complete");
    expect(status("openai", "/v1/chat/completions", { usage: {} })).toBe("unterminated");
    expect(status("openai", "/v1/responses", { id: "r", usage: { input_tokens: 5, output_tokens: 1 } })).toBe("complete");
    // Round 7 (M3): an object that names itself a Responses response needs its status; counters
    // alone no longer complete it (this line expected "complete" before).
    expect(status("openai", "/v1/responses", { id: "r", object: "response", usage: { input_tokens: 5, output_tokens: 1 } })).toBe("unterminated");
    expect(status("openai", "/v1/responses", { id: "r", object: "response", status: "completed", usage: { input_tokens: 5, output_tokens: 1 } })).toBe("complete");
    expect(status("openai", "/v1/responses", { id: "r", object: "response" })).toBe("unterminated");
    expect(status("anthropic", "/v1/messages", { type: "message", stop_reason: "end_turn" })).toBe("complete");
    expect(status("anthropic", "/v1/messages", { usage: { input_tokens: 3, output_tokens: 1 } })).toBe("complete");
    const gem = "/v1beta/models/gemini-2.5-pro:generateContent";
    expect(status("gemini", gem, { candidates: [{ content: { parts: [] }, finishReason: "STOP" }] })).toBe("complete");
    expect(status("gemini", gem, { candidates: [{ content: { parts: [] } }] })).toBe("unterminated");
    expect(status("gemini", gem, { promptFeedback: { blockReason: "SAFETY" } })).toBe("complete");
    expect(status("local-openai", "/completion", { content: "x", stop: true })).toBe("complete");
  });
});
