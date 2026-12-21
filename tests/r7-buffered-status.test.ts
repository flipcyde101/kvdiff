import { describe, expect, it } from "vitest";
import { parseProviderBody } from "../src/proxy/server.js";

/*
 * Round 7 (Astra M3, 6A03, 7A01): what a buffered 2xx body says about the generation.
 * M3:   an object that names itself (`object: "response"`, `chat.completion`, ...) is that
 *       operation's response and needs its terminal evidence, whatever else it carries; the
 *       choices are exactly the requested ones (no extra, none repeated); an explicit null index
 *       is not a position.
 * 6A03: usage counters alone complete only a usage-only reply: who answered and the counters,
 *       nothing else. Any other member (a job id, a queue flag, a message) is not that.
 * 7A01: on an unknown route the operation a body names itself is read first, so an unrelated
 *       scalar `output` or `content` beside finished choices does not hide them.
 */
type Provider = Parameters<typeof parseProviderBody>[0];
const status = (provider: Provider, route: string | undefined, body: unknown, choices?: number | null) => {
  const out = parseProviderBody(provider, JSON.stringify(body), route, choices);
  return out.kind === "readable" ? out.generationStatus : "malformed";
};
const CHAT = "/v1/chat/completions";
const TEXT = "/v1/completions";
const RESP = "/v1/responses";
const MSG = "/v1/messages";
const GEM = "/v1beta/models/gemini-2.5-pro:generateContent";
const usage = { prompt_tokens: 10, completion_tokens: 1 };
const fin = (index?: number | null) => (index === undefined ? { finish_reason: "stop" } : { index, finish_reason: "stop" });

describe("M3 (round 7): a response that names its operation needs that operation's terminal evidence", () => {
  it("the reviewer's identified Responses object without a status is unfinished", () => {
    const body = { object: "response", usage: { input_tokens: 10 } };
    expect(status("openai", RESP, body)).toBe("unterminated");
    expect(status("openai", undefined, body)).toBe("unterminated");
    expect(status("local-openai", RESP, body)).toBe("unterminated");
    expect(status("openai", RESP, { id: "r", object: "response", model: "gpt-5", usage: { input_tokens: 10, output_tokens: 1 } })).toBe("unterminated");
    // with its status it completes, and a reply that names nothing is still a usage-only reply
    expect(status("openai", RESP, { id: "r", object: "response", status: "completed", usage: { input_tokens: 10 } })).toBe("complete");
    expect(status("openai", RESP, { id: "r", usage: { input_tokens: 10, output_tokens: 1 } })).toBe("complete");
  });

  it("an identified chat or text completion without finished choices is unfinished", () => {
    expect(status("openai", CHAT, { id: "c", object: "chat.completion", usage })).toBe("unterminated");
    expect(status("openai", TEXT, { id: "c", object: "text_completion", usage })).toBe("unterminated");
    expect(status("openai", undefined, { object: "chat.completion", usage })).toBe("unterminated");
    expect(status("openai", CHAT, { id: "c", object: "chat.completion", choices: [fin(0)], usage })).toBe("complete");
  });

  it("another operation's object is not this route's reply", () => {
    expect(status("openai", CHAT, { object: "response", usage })).toBe("unterminated");
    expect(status("openai", RESP, { object: "chat.completion", choices: [fin(0)], usage })).toBe("unterminated");
    expect(status("openai", CHAT, { type: "message", usage })).toBe("unterminated");
    expect(status("anthropic", MSG, { object: "chat.completion", usage: { input_tokens: 10 } })).toBe("unterminated");
  });

  it("the choices are exactly the requested ones: no extra and none repeated", () => {
    expect(status("openai", CHAT, { choices: [fin(0), fin(0), fin(1)], usage }, 2)).toBe("unterminated");
    expect(status("openai", CHAT, { choices: [fin(0), fin(1), fin(1)], usage }, 2)).toBe("unterminated");
    expect(status("openai", CHAT, { choices: [fin(0), fin(0)], usage }, null)).toBe("unterminated");
    expect(status("openai", TEXT, { choices: [fin(0), fin(0), fin(1)], usage }, 2)).toBe("unterminated");
    expect(status("openai", CHAT, { choices: [fin(0), fin(1)], usage }, 2)).toBe("complete");
    expect(status("openai", CHAT, { choices: [fin(1), fin(0)], usage }, null)).toBe("complete");
  });

  it("an explicit null index is not a position; an omitted one is the choice's place in the list", () => {
    expect(status("openai", CHAT, { choices: [fin(null)], usage }, null)).toBe("unterminated");
    expect(status("openai", CHAT, { choices: [fin(0), fin(null)], usage }, 2)).toBe("unterminated");
    expect(status("openai", CHAT, { choices: [fin(null), fin(null)], usage }, 2)).toBe("unterminated");
    expect(status("openai", CHAT, { choices: [fin(), fin()], usage }, 2)).toBe("complete");
    expect(status("openai", CHAT, { choices: [fin()], usage }, null)).toBe("complete");
  });
});

describe("6A03 (round 7): counters alone complete only a usage-only reply", () => {
  it("the reviewer's queued job acknowledgement is unfinished on every operation", () => {
    const ack = { queued: true, job_id: "j" };
    expect(status("openai", CHAT, { ...ack, usage })).toBe("unterminated");
    expect(status("local-openai", CHAT, { ...ack, usage })).toBe("unterminated");
    expect(status("openai", TEXT, { ...ack, usage })).toBe("unterminated");
    expect(status("openai", RESP, { ...ack, usage: { input_tokens: 10 } })).toBe("unterminated");
    expect(status("openai", undefined, { ...ack, usage })).toBe("unterminated");
    expect(status("anthropic", MSG, { ...ack, usage: { input_tokens: 10 } })).toBe("unterminated");
    expect(status("anthropic", undefined, { ...ack, usage: { input_tokens: 10 } })).toBe("unterminated");
    expect(status("gemini", GEM, { ...ack, usageMetadata: { promptTokenCount: 3 } })).toBe("unterminated");
    expect(status("local-openai", "/completion", { ...ack, tokens_evaluated: 3 })).toBe("unterminated");
  });

  it("other envelopes beside usage are not a finished generation either", () => {
    for (const extra of [{ message: "accepted" }, { result: null }, { data: [] }, { task: { id: "t" } }, { ok: true }, { state: "waiting" }, { accepted: true }]) {
      expect(status("openai", CHAT, { ...extra, usage }), JSON.stringify(extra)).toBe("unterminated");
      expect(status("anthropic", MSG, { ...extra, usage: { input_tokens: 10 } }), JSON.stringify(extra)).toBe("unterminated");
    }
  });

  it("a usage-only reply still completes: counters, and at most who answered", () => {
    expect(status("openai", CHAT, { usage })).toBe("complete");
    expect(status("openai", CHAT, { id: "c", usage })).toBe("complete");
    expect(status("openai", CHAT, { id: "c", model: "m", created: 1, system_fingerprint: "fp", service_tier: "default", usage })).toBe("complete");
    expect(status("openai", TEXT, { id: "c", model: "m", usage })).toBe("complete");
    expect(status("openai", RESP, { id: "r", model: "m", created_at: 1, usage: { input_tokens: 10 } })).toBe("complete");
    expect(status("openai", undefined, { id: "c", model: "m", usage })).toBe("complete");
    expect(status("anthropic", MSG, { usage: { input_tokens: 10, output_tokens: 1 } })).toBe("complete");
    expect(status("anthropic", MSG, { id: "msg_1", model: "claude-sonnet-4-5", usage: { input_tokens: 10 } })).toBe("complete");
    expect(status("anthropic", undefined, { id: "msg_1", model: "m", usage: { input_tokens: 10 } })).toBe("complete");
    expect(status("gemini", GEM, { usageMetadata: { promptTokenCount: 3 } })).toBe("complete");
    expect(status("gemini", GEM, { modelVersion: "gemini-2.5-pro", responseId: "r", usageMetadata: { promptTokenCount: 3 } })).toBe("complete");
    expect(status("local-openai", CHAT, { id: "c", model: "m", timings: { prompt_n: 5 } })).toBe("complete");
    expect(status("local-openai", "/completion", { model: "m", tokens_evaluated: 3, tokens_predicted: 1 })).toBe("complete");
  });

  it("without counters nothing completes", () => {
    expect(status("openai", CHAT, { id: "c", model: "m" })).toBe("unterminated");
    expect(status("openai", CHAT, {})).toBe("unterminated");
    expect(status("anthropic", MSG, { id: "msg_1", usage: {} })).toBe("unterminated");
  });
});

describe("7A01 (round 7): on an unknown route the operation a body names comes first", () => {
  it("the reviewer's chat completion with scalar gateway metadata is complete", () => {
    const body = { object: "chat.completion", output: "gateway display text", choices: [{ index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 10 } };
    expect(status("openai", undefined, body)).toBe("complete");
    expect(status("local-openai", undefined, body)).toBe("complete");
    expect(status("openai", undefined, { object: "chat.completion", content: "meta", choices: [fin(0)], usage })).toBe("complete");
    expect(status("openai", undefined, { object: "text_completion", output: 1, content: 2, choices: [fin(0)], usage })).toBe("complete");
  });

  it("an OpenAI body is not read as an Anthropic message, nor the reverse", () => {
    expect(status("openai", undefined, { content: "meta", choices: [fin(0)], usage })).toBe("complete");
    expect(status("anthropic", undefined, { choices: "meta", content: [{ type: "text", text: "x" }], stop_reason: "end_turn" })).toBe("complete");
  });

  it("the named operation's own fields are still read strictly", () => {
    expect(status("openai", undefined, { object: "chat.completion", choices: [{ index: 0 }], usage })).toBe("unterminated");
    expect(status("openai", undefined, { object: "response", output: "x", status: "completed", usage: { input_tokens: 10 } })).toBe("unterminated");
    expect(status("openai", undefined, { object: "response", status: "completed", choices: [{ index: 0 }], usage: { input_tokens: 10 } })).toBe("complete");
    expect(status("anthropic", undefined, { type: "message", content: "x", stop_reason: "end_turn" })).toBe("unterminated");
    // without a name, a container of the provider's own operations still decides, in order
    expect(status("openai", undefined, { output: null, choices: [fin(0)], usage })).toBe("unterminated");
    expect(status("openai", undefined, { status: "queued", object: "chat.completion", choices: [fin(0)], usage })).toBe("unterminated");
  });
});
