import { describe, expect, it } from "vitest";
import { detectCompaction } from "../src/diff/compaction.js";

/**
 * Sixth review, R02: the summary is the first conversation item, a single text part opening with an
 * agent's exact continuation wording, or an explicit provider `compaction` item. A quoted copy in a
 * multipart message, or in any later item, never confirms a compaction (no_summary_marker).
 */

const system = "You are Claude Code, Anthropic's official CLI for Claude.";
const tools = [{ name: "Bash", description: "Run a shell command.", input_schema: { type: "object" } }];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `step ${i}: worked on the login flow` }));
const prev = { model: "claude-sonnet-4-5", system, tools, messages: history(12) };
const gapsOf = (messages: unknown[]) => detectCompaction("anthropic", prev, { model: "claude-sonnet-4-5", system, tools, messages })?.gaps ?? null;
const CC = "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: login fixed.";

describe("R02: only a first item that is the agent's own summary confirms", () => {
  it("an ordinary instruction followed by a quoted continuation in another text part", () => {
    expect(
      gapsOf([{ role: "user", content: [{ type: "text", text: "Translate the following agent log literally." }, { type: "text", text: CC }] }])
    ).toContain("no_summary_marker");
  });

  it("the continuation as the first of several parts is still a multipart message", () => {
    expect(gapsOf([{ role: "user", content: [{ type: "text", text: CC }, { type: "text", text: "and also this" }] }])).toContain("no_summary_marker");
  });

  it("a continuation behind any kept item is a later turn, not the summary", () => {
    const reminder = { role: "user", content: "<system-reminder>cwd /repo</system-reminder>" };
    const shape = detectCompaction(
      "anthropic",
      { ...prev, messages: [reminder, ...history(12)] },
      { ...prev, messages: [reminder, { role: "user", content: CC }] }
    );
    expect(shape?.keptMessages).toBe(1);
    expect(shape?.gaps).toContain("no_summary_marker");
  });

  it("Gemini CLI: a state snapshot behind a setup message and acknowledgement does not qualify", () => {
    const setup = { role: "user", parts: [{ text: "This is the Gemini CLI. We are setting up the context for our chat." }] };
    const ack = { role: "model", parts: [{ text: "Got it. Thanks for the context!" }] };
    const contents = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `step ${i}` }] }));
    const shape = detectCompaction(
      "gemini",
      { systemInstruction: { parts: [{ text: "s" }] }, contents: [setup, ack, ...contents] },
      { systemInstruction: { parts: [{ text: "s" }] }, contents: [setup, ack, { role: "user", parts: [{ text: "<state_snapshot>done</state_snapshot>" }] }] }
    );
    expect(shape?.gaps).toContain("no_summary_marker");
  });

  it("a compaction item behind a kept item does not qualify either", () => {
    const env = { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd=/repo</environment_context>" }] };
    const work = Array.from({ length: 10 }, (_, i) => ({ type: "function_call_output", call_id: `c${i}`, output: `out ${i}` }));
    const shape = detectCompaction(
      "openai",
      { model: "gpt-5.4", instructions: "x", tools, input: [env, ...work] },
      { model: "gpt-5.4", instructions: "x", tools, input: [env, { type: "compaction", encrypted_content: "abc" }] }
    );
    expect(shape?.gaps).toContain("no_summary_marker");
  });
});

describe("R02: agents' own first-item summaries confirm", () => {
  it("Claude Code: string content, or a single text part", () => {
    expect(gapsOf([{ role: "user", content: CC }])).toEqual([]);
    expect(gapsOf([{ role: "user", content: [{ type: "text", text: CC, cache_control: { type: "ephemeral" } }] }])).toEqual([]);
  });

  it("Codex: a single input_text part opening with its summary prefix", () => {
    const work = Array.from({ length: 10 }, (_, i) => ({ type: "function_call_output", call_id: `c${i}`, output: `out ${i}` }));
    const summary = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Another language model started to solve this problem and produced a summary of its thinking process: done." }],
    };
    const shape = detectCompaction("openai", { model: "gpt-5.4", instructions: "x", tools, input: work }, { model: "gpt-5.4", instructions: "x", tools, input: [summary] });
    expect(shape?.gaps).toEqual([]);
  });

  it("Gemini CLI: a state snapshot as the first content", () => {
    const contents = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `step ${i}` }] }));
    const shape = detectCompaction(
      "gemini",
      { systemInstruction: { parts: [{ text: "s" }] }, contents },
      { systemInstruction: { parts: [{ text: "s" }] }, contents: [{ role: "user", parts: [{ text: "<state_snapshot>done</state_snapshot>" }] }] }
    );
    expect(shape?.gaps).toEqual([]);
  });

  it("a Responses compaction item as the first item", () => {
    const work = Array.from({ length: 10 }, (_, i) => ({ type: "function_call_output", call_id: `c${i}`, output: `out ${i}` }));
    const shape = detectCompaction(
      "openai",
      { model: "gpt-5.4", instructions: "x", tools, input: work },
      { model: "gpt-5.4", instructions: "x", tools, input: [{ type: "compaction", encrypted_content: "abc" }] }
    );
    expect(shape?.gaps).toEqual([]);
  });
});
