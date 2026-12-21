import { describe, expect, it } from "vitest";
import { detectCompaction } from "../src/diff/compaction.js";
import { findSectionBreak } from "../src/diff/sections.js";
import { extractConversationFingerprint, encodeHistory } from "../src/diff/thread.js";
import type { ProviderKind } from "../src/types.js";

/**
 * Neon S13. Anthropic breakpoints are ignored only where the Messages API defines them (each tool,
 * each system block, a message, its content blocks and a tool_result's blocks), in every comparison
 * (T01 fixed compaction.ts only): a key named cache_control anywhere else is prompt content. And
 * four more opaque content forms give no byte bound for the kept part.
 */

const claude = "claude-sonnet-4-5";
const tool = (cc: unknown) => ({ name: "http_get", description: "Fetch a URL.", input_schema: { type: "object", properties: { cache_control: cc } } });
const call = (cc: string) => ({ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "http_get", input: { url: "https://x.test", cache_control: cc } }] });
const user = (text: string, bp = false) => ({ role: "user", content: [{ type: "text", text, ...(bp ? { cache_control: { type: "ephemeral" } } : {}) }] });

function sectionBreak(prev: unknown, curr: unknown) {
  const p = JSON.stringify(prev);
  const c = JSON.stringify(curr);
  return findSectionBreak("anthropic", Buffer.from(p), Buffer.from(c), JSON.parse(p), JSON.parse(c));
}
const fp = (body: unknown) => extractConversationFingerprint("anthropic", Buffer.from(JSON.stringify(body), "utf8"));

describe("section breaks: only breakpoints are ignored", () => {
  it("a tool schema property named cache_control is a tool change", () => {
    const b = sectionBreak(
      { model: claude, tools: [tool({ type: "string" })], messages: [user("hi")] },
      { model: claude, tools: [tool({ type: "integer" })], messages: [user("hi")] }
    );
    expect(b?.section).toBe("tools");
    expect(b?.jsonPath).toMatch(/^\$\.tools\[0\]\.input_schema\.properties\.cache_control/);
  });

  it("a tool call argument named cache_control is a history change", () => {
    const b = sectionBreak(
      { model: claude, messages: [user("hi"), call("max-age=60"), user("next")] },
      { model: claude, messages: [user("hi"), call("no-store"), user("next")] }
    );
    expect(b?.section).toBe("history");
    expect(b?.jsonPath).toMatch(/^\$\.messages\[1\]\.content\[0\]\.input\.cache_control/);
  });

  it("moved breakpoints on tools, system blocks and content blocks are still no change", () => {
    const sys = (bp: boolean) => [{ type: "text", text: "Be brief.", ...(bp ? { cache_control: { type: "ephemeral" } } : {}) }];
    const t = (bp: boolean) => ({ ...tool({ type: "string" }), ...(bp ? { cache_control: { type: "ephemeral" } } : {}) });
    const b = sectionBreak(
      { model: claude, system: sys(true), tools: [t(true)], messages: [user("hi", true)] },
      { model: claude, system: sys(false), tools: [t(false)], messages: [user("hi"), { role: "assistant", content: "ok" }, user("next", true)] }
    );
    expect(b?.section).toBeNull();
    expect(b?.appendOnly).toBe(true);
  });
});

describe("conversation fingerprints: only breakpoints are ignored", () => {
  it("a tool call argument named cache_control is part of the history", () => {
    const a = fp({ model: claude, messages: [user("hi"), call("max-age=60"), user("next")] });
    const b = fp({ model: claude, messages: [user("hi"), call("no-store"), user("next")] });
    expect(encodeHistory(a.history)).not.toBe(encodeHistory(b.history));
  });

  it("a moved breakpoint is not", () => {
    const a = fp({ model: claude, system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }], messages: [user("hi", true)] });
    const b = fp({ model: claude, system: [{ type: "text", text: "s" }], messages: [user("hi")] });
    expect(encodeHistory(a.history)).toBe(encodeHistory(b.history));
    expect(a.systemHash).toBe(b.systemHash);
    expect(a.firstUserHash).toBe(b.firstUserHash);
  });

  it("a tool_result block's breakpoint is not", () => {
    const result = (bp: boolean) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "200 OK", ...(bp ? { cache_control: { type: "ephemeral" } } : {}) }] }] });
    const a = fp({ model: claude, messages: [user("hi"), call("x"), result(true)] });
    const b = fp({ model: claude, messages: [user("hi"), call("x"), result(false)] });
    expect(encodeHistory(a.history)).toBe(encodeHistory(b.history));
  });
});

describe("more opaque forms give no byte bound for the kept part", () => {
  const CC = "This session is being continued from a previous conversation that ran out of context. Summary: done.";
  const task = { role: "user", content: "Fix login." };
  const fill = (n: number, assistant = "assistant") => Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? assistant : "user", content: `Step ${i}.` }));
  const bound = (provider: ProviderKind, prev: Record<string, unknown>, curr: Record<string, unknown>) => detectCompaction(provider, prev, curr)?.keptTokenBound;

  it("Anthropic redacted_thinking", () => {
    const kept = { role: "assistant", content: [{ type: "redacted_thinking", data: "EmwKAhgBEgy3" }, { type: "text", text: "Done." }] };
    const plain = { role: "assistant", content: [{ type: "text", text: "Done." }] };
    expect(bound("anthropic", { model: claude, messages: [task, plain, ...fill(12)] }, { model: claude, messages: [task, plain, { role: "user", content: CC }] })).not.toBeNull();
    expect(bound("anthropic", { model: claude, messages: [task, kept, ...fill(12)] }, { model: claude, messages: [task, kept, { role: "user", content: CC }] })).toBeNull();
  });

  it("an OpenAI Chat assistant audio reference", () => {
    const kept = { role: "assistant", audio: { id: "audio_123" } };
    const sum = { role: "user", content: "Another language model started to solve this problem and produced a summary of its thinking process: done." };
    expect(bound("openai", { model: "g", messages: [task, kept, ...fill(12)] }, { model: "g", messages: [task, kept, sum] })).toBeNull();
  });

  it("an OpenAI Responses image_generation_call", () => {
    const kept = { type: "image_generation_call", id: "ig_1", result: "iVBORw0KGgo=" };
    const sum = { role: "user", content: "Another language model started to solve this problem and produced a summary of its thinking process: done." };
    expect(bound("openai", { model: "g", input: [task, kept, ...fill(12)] }, { model: "g", input: [task, kept, sum] })).toBeNull();
  });

  it("a Gemini thought signature", () => {
    for (const key of ["thoughtSignature", "thought_signature"]) {
      const kept = { role: "model", parts: [{ text: "Plan.", [key]: "Cv0BAb4+9vu" }] };
      const turns = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `step ${i}` }] }));
      const snap = { role: "user", parts: [{ text: "<state_snapshot>done</state_snapshot>" }] };
      const t = { role: "user", parts: [{ text: "Fix login." }] };
      expect(bound("gemini", { contents: [t, kept, ...turns] }, { contents: [t, kept, snap] })).toBeNull();
    }
  });
});
