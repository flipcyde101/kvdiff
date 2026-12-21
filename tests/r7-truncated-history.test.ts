import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { findSectionBreak } from "../src/diff/sections.js";
import type { ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Seventh review, N28: when the current request has fewer history items than the baseline, every
 * item it kept was added to the stable prefix, and then the offset of the array's closing bracket
 * was added on top: the kept items counted twice. On a small local request that crossed the
 * hybrid-attention threshold and reported a full reprocess with more "identical bytes" than the
 * request has.
 */

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");
const buf = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8");

function prevTurn(provider: ProviderKind, body: unknown, model: string, total: number): TurnRecord {
  return {
    id: 1, sessionId: "s", turnIndex: 1, timestampMs: 1_700_000_000_000, provider, endpoint: "/v1/chat/completions", model, statusCode: 200,
    latencyMs: 100, healed: false, healChanges: [],
    usage: { inputTokens: total, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: total },
    costUsd: 0,
    diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
    rawRequestBody: JSON.stringify(body),
  };
}

describe("N28: kept items of a truncated history are counted once", () => {
  const sys = { role: "system", content: "You are a careful reviewer of small diffs. Keep answers short." };
  const user = { role: "user", content: "Review the retry loop in fetchWithBackoff for an off-by-one." };
  const assistant = { role: "assistant", content: "The loop runs one extra time when attempts equals maxAttempts." };

  it("OpenAI-compatible chat: a system message and one kept message", () => {
    const prev = { model: "qwen", messages: [sys, user, assistant] };
    const curr = { model: "qwen", messages: [sys, user] };
    const found = findSectionBreak("local-openai", buf(prev), buf(curr))!;
    expect(found.section).toBe("history");
    expect(found.jsonPath).toBe("$.messages[2]");
    // The system message and the kept user message, each once.
    expect(found.stablePrefixBytes).toBe(bytes(sys) + bytes(user));
    expect(found.stablePrefixBytes).toBeLessThan(buf(curr).length);
  });

  it("Anthropic, Gemini and Responses histories: the kept items, once", () => {
    const m = (i: number) => ({ role: i % 2 ? "assistant" : "user", content: `message number ${i} of the conversation` });
    const anthropic = findSectionBreak("anthropic", buf({ system: "sys", messages: [m(0), m(1), m(2), m(3)] }), buf({ system: "sys", messages: [m(0), m(1)] }))!;
    expect(anthropic.jsonPath).toBe("$.messages[2]");
    expect(anthropic.stablePrefixBytes).toBe(bytes("sys") + bytes(m(0)) + bytes(m(1)));

    const c = (i: number) => ({ role: i % 2 ? "model" : "user", parts: [{ text: `content number ${i}` }] });
    const gemini = findSectionBreak("gemini", buf({ contents: [c(0), c(1), c(2)] }), buf({ contents: [c(0)] }))!;
    expect(gemini.jsonPath).toBe("$.contents[1]");
    expect(gemini.stablePrefixBytes).toBe(bytes(c(0)));

    const responses = findSectionBreak("openai", buf({ instructions: "sys", input: [m(0), m(1), m(2)] }), buf({ instructions: "sys", input: [m(0), m(1)] }))!;
    expect(responses.jsonPath).toBe("$.input[2]");
    expect(responses.stablePrefixBytes).toBe(bytes("sys") + bytes(m(0)) + bytes(m(1)));
  });

  it("a history cut to nothing has no stable history bytes", () => {
    const found = findSectionBreak("anthropic", buf({ messages: [{ role: "user", content: "a" }] }), buf({ messages: [] }))!;
    expect(found.jsonPath).toBe("$.messages[0]");
    expect(found.stablePrefixBytes).toBe(0);
  });

  it("a change inside a kept item still counts the bytes in front of it within that item", () => {
    const prev = { messages: [{ role: "user", content: "aaaa" }, { role: "assistant", content: "bbbb-old" }] };
    const curr = { messages: [{ role: "user", content: "aaaa" }, { role: "assistant", content: "bbbb-new" }] };
    const found = findSectionBreak("anthropic", buf(prev), buf(curr))!;
    expect(found.jsonPath).toBe("$.messages[1].content");
    expect(found.stablePrefixBytes).toBe(bytes(curr.messages[0]) + '{"role":"assistant","content":"bbbb-'.length);
  });

  it("the reviewer's local request is not a full reprocess of more bytes than it has", () => {
    const prev = { model: "qwen", messages: [sys, user, assistant] };
    const curr = { model: "qwen", messages: [sys, user] };
    const usage: TokenUsage = { inputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: 60 };
    const d = diagnoseCacheBreak({
      provider: "local-openai", prevTurn: prevTurn("local-openai", prev, "qwen", 90), currBody: buf(curr), currModel: "qwen",
      currTimestampMs: 1_700_000_010_000, currUsage: usage,
    });
    expect(buf(curr).length).toBeLessThan(256);
    expect(d.fullReprocess).toBeUndefined();
    expect(d.summary).not.toMatch(/bytes before the change were identical/);
  });
});
