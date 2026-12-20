import { describe, expect, it } from "vitest";
import { parseProviderBody } from "../src/proxy/server.js";

/*
 * M3 / C02 (round 5): completion evidence is provider-specific and positive. When the recognized
 * operation's generation container is present (chat `choices`, Responses `status`/`output`,
 * Anthropic `content`/`stop_reason`, Gemini `candidates`), it must carry that operation's terminal
 * evidence; usage counters are the fallback only for a genuinely minimal body. Generic `status`
 * metadata outside an operation's own semantics neither completes nor invalidates a generation,
 * while a known nonterminal state still wins.
 */
type Provider = Parameters<typeof parseProviderBody>[0];
const status = (provider: Provider, route: string | undefined, body: unknown, choices?: number | null) => {
  const out = parseProviderBody(provider, JSON.stringify(body), route, choices);
  return out.kind === "readable" ? out.generationStatus : "malformed";
};
const CHAT = "/v1/chat/completions";
const RESP = "/v1/responses";
const GEM = "/v1beta/models/gemini-2.5-pro:generateContent";

describe("M3 (round 5): usage never completes a container without terminal evidence", () => {
  it("the reviewer's unfinished second choice with usage", () => {
    const body = { choices: [{ index: 0, finish_reason: "stop" }, { index: 1 }], usage: { prompt_tokens: 10 } };
    expect(status("openai", CHAT, body)).toBe("unterminated");
    expect(status("openai", undefined, body)).toBe("unterminated");
    expect(status("local-openai", CHAT, body)).toBe("unterminated");
  });

  it("other containers without terminal evidence stay unterminated despite usage", () => {
    expect(status("openai", CHAT, { choices: [], usage: { prompt_tokens: 10 } })).toBe("unterminated");
    expect(status("openai", RESP, { object: "response", output: [], usage: { input_tokens: 10 } })).toBe("unterminated");
    expect(status("anthropic", "/v1/messages", { type: "message", content: [{ type: "text", text: "x" }], usage: { input_tokens: 3 } })).toBe("unterminated");
    expect(status("gemini", GEM, { candidates: [{ content: { parts: [] } }], usageMetadata: { promptTokenCount: 3 } })).toBe("unterminated");
  });

  it("a generic Responses success acknowledgement is not a completed response", () => {
    expect(status("openai", RESP, { status: "success" })).toBe("unterminated");
    expect(status("openai", RESP, { status: "ok", usage: { input_tokens: 10 } })).toBe("unterminated");
    expect(status("openai", RESP, { object: "response", status: "done" })).toBe("unterminated");
    expect(status("openai", RESP, { object: "response", status: "completed" })).toBe("complete");
  });

  it("buffered chat responses honour the requested choice count", () => {
    const one = { choices: [{ index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1 } };
    expect(status("openai", CHAT, one, 2)).toBe("unterminated");
    expect(status("openai", CHAT, one, null)).toBe("complete");
    const two = { choices: [{ index: 0, finish_reason: "stop" }, { index: 1, finish_reason: "length" }], usage: { prompt_tokens: 10 } };
    expect(status("openai", CHAT, two, 2)).toBe("complete");
    const dup = { choices: [{ index: 0, finish_reason: "stop" }, { index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 10 } };
    expect(status("openai", CHAT, dup, 2)).toBe("unterminated");
  });
});

describe("C02 (round 5): unrelated status metadata does not invalidate a finished generation", () => {
  it("the reviewer's OpenAI-compatible gateway reply is complete", () => {
    const body = {
      status: "ok",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Done" } }],
      usage: { prompt_tokens: 100, completion_tokens: 1 },
    };
    expect(status("openai", CHAT, body)).toBe("complete");
    expect(status("local-openai", CHAT, body)).toBe("complete");
  });

  it("each provider's own evidence is read, not another provider's", () => {
    // Anthropic evidence on a chat route is not chat evidence; usage-free, so unfinished.
    expect(status("openai", CHAT, { type: "message", stop_reason: "end_turn" })).toBe("unterminated");
    // A gateway field named `stop` is not llama.cpp evidence on a chat route.
    expect(status("openai", CHAT, { choices: [{ index: 0, finish_reason: "stop" }], stop: false })).toBe("complete");
    // A `stop_reason: null` gateway field does not undo a finished chat choice.
    expect(status("openai", CHAT, { choices: [{ index: 0, finish_reason: "stop" }], stop_reason: null })).toBe("complete");
    expect(status("anthropic", "/v1/messages", { type: "message", stop_reason: "end_turn", status: "ok", content: [] })).toBe("complete");
    expect(status("gemini", GEM, { status: "ok", candidates: [{ finishReason: "STOP" }] })).toBe("complete");
  });

  it("a known nonterminal state still wins", () => {
    const body = { status: "in_progress", choices: [{ index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 1 } };
    expect(status("openai", CHAT, body)).toBe("unterminated");
    expect(status("anthropic", "/v1/messages", { status: "queued", type: "message", stop_reason: "end_turn", content: [] })).toBe("unterminated");
  });
});
