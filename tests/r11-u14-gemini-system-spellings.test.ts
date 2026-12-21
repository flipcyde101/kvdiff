import { describe, expect, it } from "vitest";
import { detectCompaction } from "../src/diff/compaction.js";
import { findSectionBreak } from "../src/diff/sections.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";

/**
 * Neon U14. (1) A Gemini request may name its system instruction both ways (systemInstruction and
 * system_instruction), and which one the provider reads is not said. One spelling that is null, or
 * an empty instruction, must not hide the other: a change in either is a system change to the
 * fingerprint, the section diff and the compaction check, and opaque media in either leaves the
 * kept part unbounded. (2) A Responses `conversation` holds server-side items in front of the input:
 * a change in it changes the context, and its size is not bounded by the request's bytes.
 */

const sys = (text: string) => ({ parts: [{ text }] });
const t = { role: "user", parts: [{ text: "Fix login." }] };
const turns = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `step ${i}` }] }));
const snap = { role: "user", parts: [{ text: "<state_snapshot>done</state_snapshot>" }] };
const fpHash = (b: unknown) => extractConversationFingerprint("gemini", Buffer.from(JSON.stringify(b), "utf8")).systemHash;

describe("U14 1: both spellings of the Gemini system instruction", () => {
  for (const [label, camel] of [["null", null], ["empty", { parts: [] }]] as const) {
    it(`a ${label} camelCase spelling does not hide a changed snake_case one`, () => {
      const a = { systemInstruction: camel, system_instruction: sys("A"), contents: [t] };
      const b = { systemInstruction: camel, system_instruction: sys("B"), contents: [t] };
      expect(fpHash(a)).not.toBe(fpHash(b));
      const brk = findSectionBreak("gemini", Buffer.from(JSON.stringify(a)), Buffer.from(JSON.stringify(b)));
      expect(brk?.section).toBe("system");
      expect(detectCompaction("gemini", { ...a, contents: [t, ...turns] }, { ...b, contents: [snap] })?.gaps).toContain("context_changed");
    });
  }

  it("opaque media in the snake_case spelling leaves the kept part unbounded", () => {
    const media = { parts: [{ inlineData: { mimeType: "image/png", data: "x" } }] };
    const body = (contents: unknown[]) => ({ systemInstruction: { parts: [] }, system_instruction: media, contents });
    expect(detectCompaction("gemini", body([t, ...turns]), body([snap]))?.keptTokenBound).toBeNull();
  });

  it("control: one spelling alone reads as before, either way it is spelled", () => {
    expect(fpHash({ systemInstruction: sys("A"), contents: [t] })).toBe(fpHash({ system_instruction: sys("A"), contents: [t] }));
    const s = detectCompaction("gemini", { system_instruction: sys("A"), contents: [t, ...turns] }, { system_instruction: sys("A"), contents: [snap] });
    expect(s?.gaps).toEqual([]);
    expect(s?.keptTokenBound).not.toBeNull();
  });
});

describe("U14 2: a Responses conversation is context in front of the input", () => {
  const work = Array.from({ length: 10 }, (_, i) => ({ type: "function_call_output", call_id: `c${i}`, output: `out ${i}` }));
  const summary = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "Another language model started to solve this problem and produced a summary of its thinking process: done." }],
  };
  const body = (conversation: string | undefined, input: unknown[]) => ({ model: "gpt-5.4", instructions: "x", ...(conversation ? { conversation } : {}), input });

  it("a changed conversation changes the context", () => {
    expect(detectCompaction("openai", body("conv_A", work), body("conv_B", [summary]))?.gaps).toContain("context_changed");
  });

  it("the same conversation leaves the kept part unbounded", () => {
    expect(detectCompaction("openai", body("conv_A", work), body("conv_A", [summary]))?.keptTokenBound).toBeNull();
  });

  it("control: without a conversation the kept part is bounded", () => {
    const s = detectCompaction("openai", body(undefined, work), body(undefined, [summary]));
    expect(s?.gaps).toEqual([]);
    expect(s?.keptTokenBound).not.toBeNull();
  });
});
