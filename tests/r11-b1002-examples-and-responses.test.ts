import { describe, expect, it } from "vitest";
import { detectCompaction } from "../src/diff/compaction.js";

/**
 * Astra B10-02 (round 11 residual): two more places hold application data, not provider-held
 * content: an Anthropic tool's `input_examples` (sample inputs, keyed like its schema) and a Gemini
 * `functionResponse.response` (the application's own JSON). An object there that looks like an
 * assistant message with `audio`, or names a `url`, is plain text whose bytes bound its tokens.
 */

const claude = "claude-sonnet-4-5";
const CC = "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: done.";
const task = { role: "user", content: "Fix login." };
const fill = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "assistant" : "user", content: `Step ${i}.` }));
const t = { role: "user", parts: [{ text: "Fix login." }] };
const turns = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `step ${i}` }] }));
const snap = { role: "user", parts: [{ text: "<state_snapshot>done</state_snapshot>" }] };

describe("B10-02: tool input examples and function responses are application data", () => {
  it("an Anthropic tool whose input example looks like an assistant message with audio", () => {
    const tools = [{
      name: "save_message",
      description: "Save a message.",
      input_schema: { type: "object", properties: { role: { type: "string" }, audio: { type: "object" } } },
      input_examples: [{ role: "assistant", audio: { enabled: false }, url: "https://x.test" }],
    }];
    const s = detectCompaction("anthropic", { model: claude, tools, messages: [task, ...fill(12)] }, { model: claude, tools, messages: [{ role: "user", content: CC }] });
    expect(s?.gaps).toEqual([]);
    expect(s?.keptTokenBound).not.toBeNull();
  });

  it("a Gemini function response carrying such an object in the kept history", () => {
    const resp = { role: "user", parts: [{ functionResponse: { name: "load_message", response: { role: "assistant", audio: { enabled: false }, fileUri: "gs://b/x" } } }] };
    const s = detectCompaction("gemini", { contents: [t, resp, ...turns] }, { contents: [t, resp, snap] });
    expect(s?.keptTokenBound).not.toBeNull();
  });

  it("control: real media beside a function response still removes the bound", () => {
    const media = { role: "user", parts: [{ functionResponse: { name: "f", response: {} } }, { inlineData: { mimeType: "image/png", data: "iVBO" } }] };
    expect(detectCompaction("gemini", { contents: [t, media, ...turns] }, { contents: [t, media, snap] })?.keptTokenBound).toBeNull();
  });
});
