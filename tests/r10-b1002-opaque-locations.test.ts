import { describe, expect, it } from "vitest";
import { detectCompaction } from "../src/diff/compaction.js";
import type { ProviderKind } from "../src/types.js";

/**
 * Astra B10-02: provider-held content (assistant audio, encrypted reasoning, media, file references)
 * is recognized where the provider defines it, not inside application data: a tool's JSON Schema or
 * a tool call's arguments. A schema property named `audio`, or a call argument named `url`, is plain
 * text whose bytes bound its tokens, so it neither removes the kept part's bound nor marks the new
 * items opaque. Real provider-held content at its own location still does.
 */

const claude = "claude-sonnet-4-5";
const CC = "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: done.";
const task = { role: "user", content: "Fix login." };
const fill = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "assistant" : "user", content: `Step ${i}.` }));
const shape = (provider: ProviderKind, prev: Record<string, unknown>, curr: Record<string, unknown>) => detectCompaction(provider, prev, curr);

describe("B10-02: application data is not provider-held content", () => {
  it("an Anthropic tool schema with properties named audio, url, inlineData, type image", () => {
    const tools = [
      {
        name: "set_preferences",
        description: "Save preferences.",
        input_schema: {
          type: "object",
          properties: { audio: { type: "boolean" }, url: { type: "string", default: "https://x.test" }, inlineData: { type: "string" }, kind: { type: "object", properties: { type: { const: "image" } } } },
        },
      },
    ];
    const s = shape("anthropic", { model: claude, tools, messages: [task, ...fill(12)] }, { model: claude, tools, messages: [{ role: "user", content: CC }] });
    expect(s?.gaps).toEqual([]);
    expect(s?.keptTokenBound).not.toBeNull();
  });

  it("an OpenAI function schema and Gemini function declarations with such properties", () => {
    const params = { type: "object", properties: { audio: { type: "object" }, file_id: { type: "string", default: "f_1" } } };
    const sum = { role: "user", content: "Another language model started to solve this problem and produced a summary of its thinking process: done." };
    const tools = [{ type: "function", function: { name: "f", parameters: params } }];
    expect(shape("openai", { model: "g", tools, messages: [task, ...fill(12)] }, { model: "g", tools, messages: [task, sum] })?.keptTokenBound).not.toBeNull();
    const gtools = [{ functionDeclarations: [{ name: "f", parameters: params }] }];
    const t = { role: "user", parts: [{ text: "Fix login." }] };
    const turns = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `step ${i}` }] }));
    const snap = { role: "user", parts: [{ text: "<state_snapshot>done</state_snapshot>" }] };
    expect(shape("gemini", { tools: gtools, contents: [t, ...turns] }, { tools: gtools, contents: [t, snap] })?.keptTokenBound).not.toBeNull();
  });

  it("tool call arguments in kept history and in the new items", () => {
    const call = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "fetch", input: { url: "https://x.test", audio: { on: true }, thoughtSignature: "abc" } }] };
    const result = { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "200 OK" }] };
    const s = shape("anthropic", { model: claude, messages: [task, call, result, ...fill(12)] }, { model: claude, messages: [task, call, result, { role: "user", content: CC }, call] });
    expect(s?.keptTokenBound).not.toBeNull();
    expect(s?.opaqueNewContent).toBe(false);
    const gcall = { role: "model", parts: [{ functionCall: { name: "fetch", args: { url: "https://x.test", fileData: "x" } } }] };
    const t = { role: "user", parts: [{ text: "Fix login." }] };
    const turns = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `step ${i}` }] }));
    const snap = { role: "user", parts: [{ text: "<state_snapshot>done</state_snapshot>" }] };
    expect(shape("gemini", { contents: [t, gcall, ...turns] }, { contents: [t, gcall, snap] })?.keptTokenBound).not.toBeNull();
  });

  it("control: provider-held content at its own location still removes the bound", () => {
    const sum = { role: "user", content: "Another language model started to solve this problem and produced a summary of its thinking process: done." };
    const audio = { role: "assistant", audio: { id: "audio_123" } };
    expect(shape("openai", { model: "g", messages: [task, audio, ...fill(12)] }, { model: "g", messages: [task, audio, sum] })?.keptTokenBound).toBeNull();
    const image = { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBO" } }] }] };
    expect(shape("anthropic", { model: claude, messages: [task, image, ...fill(12)] }, { model: claude, messages: [task, image, { role: "user", content: CC }] })?.keptTokenBound).toBeNull();
    const sig = { role: "model", parts: [{ functionCall: { name: "f", args: {} }, thoughtSignature: "Cv0B" }] };
    const t = { role: "user", parts: [{ text: "Fix login." }] };
    const turns = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `step ${i}` }] }));
    const snap = { role: "user", parts: [{ text: "<state_snapshot>done</state_snapshot>" }] };
    expect(shape("gemini", { contents: [t, sig, ...turns] }, { contents: [t, sig, snap] })?.keptTokenBound).toBeNull();
  });
});
