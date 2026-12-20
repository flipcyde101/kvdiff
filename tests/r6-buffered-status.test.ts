import { describe, expect, it } from "vitest";
import { parseProviderBody } from "../src/proxy/server.js";

/*
 * M3 / 6A03 / 6A04 (round 6): a generation container is recognised by the PRESENCE of its fields,
 * valid or not, and then needs valid terminal evidence; choice indexes must be the requested ones;
 * the usage-counter fallback applies only to a minimal body (no status, no foreign discriminator).
 */
type Provider = Parameters<typeof parseProviderBody>[0];
const status = (provider: Provider, route: string | undefined, body: unknown, choices?: number | null) => {
  const out = parseProviderBody(provider, JSON.stringify(body), route, choices);
  return out.kind === "readable" ? out.generationStatus : "malformed";
};
const CHAT = "/v1/chat/completions";
const RESP = "/v1/responses";
const MSG = "/v1/messages";

describe("M3 (round 6): invalid generation fields still mark a container", () => {
  it("the reviewer's Responses reply with null status and output is unfinished", () => {
    const body = { object: "response", status: null, output: null, usage: { input_tokens: 10 } };
    expect(status("openai", RESP, body)).toBe("unterminated");
    expect(status("openai", undefined, body)).toBe("unterminated");
    expect(status("openai", RESP, { output: "x", status: "completed", usage: { input_tokens: 10 } })).toBe("unterminated");
    expect(status("openai", RESP, { object: "response", status: 7, usage: { input_tokens: 10 } })).toBe("unterminated");
  });

  it("explicit choice indexes must be the requested ones", () => {
    const gap = { choices: [{ index: 0, finish_reason: "stop" }, { index: 2, finish_reason: "stop" }], usage: { prompt_tokens: 10 } };
    expect(status("openai", CHAT, gap, 2)).toBe("unterminated");
    const negative = { choices: [{ index: -1, finish_reason: "stop" }, { index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 10 } };
    expect(status("openai", CHAT, negative, 2)).toBe("unterminated");
    const fractional = { choices: [{ index: 0.5, finish_reason: "stop" }, { index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 10 } };
    expect(status("openai", CHAT, fractional, 2)).toBe("unterminated");
    const ok = { choices: [{ index: 1, finish_reason: "stop" }, { index: 0, finish_reason: "length" }], usage: { prompt_tokens: 10 } };
    expect(status("openai", CHAT, ok, 2)).toBe("complete");
    expect(status("openai", CHAT, { choices: [{ index: 3, finish_reason: "stop" }], usage: { prompt_tokens: 10 } }, null)).toBe("unterminated");
  });
});

describe("6A03 (round 6): a status-bearing acknowledgement with usage is not a minimal response", () => {
  it("the reviewer's accepted acknowledgement stays unfinished", () => {
    expect(status("openai", CHAT, { status: "accepted", usage: { prompt_tokens: 10 } })).toBe("unterminated");
    expect(status("local-openai", CHAT, { status: "ok", usage: { prompt_tokens: 10 } })).toBe("unterminated");
    expect(status("anthropic", MSG, { status: "accepted", usage: { input_tokens: 10 } })).toBe("unterminated");
  });

  it("a minimal usage-only body still completes, and status metadata beside finished choices is fine", () => {
    expect(status("openai", CHAT, { usage: { prompt_tokens: 10, completion_tokens: 1 } })).toBe("complete");
    expect(status("anthropic", MSG, { usage: { input_tokens: 10, output_tokens: 1 } })).toBe("complete");
    expect(status("openai", CHAT, { status: "ok", choices: [{ index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 10 } })).toBe("complete");
  });
});

describe("6A04 (round 6): only an Anthropic message envelope completes on /v1/messages", () => {
  it("the reviewer's non-message object with a stop_reason is unfinished", () => {
    expect(status("anthropic", MSG, { type: "ack", stop_reason: "waiting" })).toBe("unterminated");
    expect(status("anthropic", MSG, { type: "ack", stop_reason: "end_turn", usage: { input_tokens: 10 } })).toBe("unterminated");
    expect(status("anthropic", MSG, { type: "message", content: "x", stop_reason: "end_turn" })).toBe("unterminated");
  });

  it("a message with a stop_reason completes", () => {
    expect(status("anthropic", MSG, { type: "message", content: [{ type: "text", text: "x" }], stop_reason: "end_turn", usage: { input_tokens: 10 } })).toBe("complete");
    expect(status("anthropic", MSG, { content: [], stop_reason: "end_turn" })).toBe("complete");
  });
});
