import { describe, expect, it } from "vitest";
import { parseProviderBody } from "../src/proxy/server.js";
import type { ProviderKind } from "../src/types.js";

/*
 * Neon R18 and Astra 8A02: on a pathless call the operation a body names itself was used even
 * when it belonged to another provider, so an unfinished Anthropic message carrying a gateway's
 * `object: "chat.completion"` was read as a finished Chat completion. The buffered classifiers
 * also took an empty string as a terminal reason.
 */

const status = (provider: ProviderKind, body: unknown, route?: string) => {
  const out = parseProviderBody(provider, JSON.stringify(body), route);
  return out.kind === "readable" ? out.generationStatus : out.kind;
};

describe("8A02 / R18.1: a named operation must belong to the provider", () => {
  it("an unfinished Anthropic message with Chat metadata stays unfinished", () => {
    const body = { type: "message", stop_reason: null, content: [], object: "chat.completion", choices: [{ index: 0, finish_reason: "stop" }] };
    expect(status("anthropic", body)).toBe("unterminated");
  });

  it("an OpenAI call does not read an Anthropic envelope as complete", () => {
    expect(status("openai", { type: "message", stop_reason: "end_turn", content: [] })).toBe("unterminated");
  });

  it("controls: each provider's own named operation still completes", () => {
    expect(status("anthropic", { type: "message", stop_reason: "end_turn", content: [] })).toBe("complete");
    expect(status("openai", { object: "chat.completion", choices: [{ index: 0, finish_reason: "stop" }] })).toBe("complete");
    expect(status("openai", { object: "text_completion", choices: [{ index: 0, finish_reason: "length" }] })).toBe("complete");
    expect(status("local-openai", { object: "text_completion", choices: [{ index: 0, finish_reason: "stop" }] })).toBe("complete");
    expect(status("openai", { object: "response", status: "completed", output: [] })).toBe("complete");
  });
});

describe("R18.2: an empty terminal reason is not one", () => {
  it.each([
    ["openai", { object: "chat.completion", choices: [{ index: 0, finish_reason: "" }] }, "/v1/chat/completions"],
    ["anthropic", { type: "message", stop_reason: "", content: [] }, "/v1/messages"],
    ["gemini", { candidates: [{ finishReason: "" }] }, "/v1beta/models/gemini-2.5-pro:generateContent"],
    ["gemini", { promptFeedback: { blockReason: "" } }, "/v1beta/models/gemini-2.5-pro:generateContent"],
  ] as const)("%s %j", (provider, body, route) => {
    expect(status(provider, body, route)).toBe("unterminated");
  });

  it("controls: nonempty reasons complete", () => {
    expect(status("gemini", { candidates: [{ finishReason: "STOP" }] }, "/v1beta/models/gemini-2.5-pro:generateContent")).toBe("complete");
    expect(status("gemini", { promptFeedback: { blockReason: "SAFETY" } }, "/v1beta/models/gemini-2.5-pro:generateContent")).toBe("complete");
  });
});
