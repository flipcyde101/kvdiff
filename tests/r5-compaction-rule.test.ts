import { describe, expect, it } from "vitest";
import { detectCompaction } from "../src/diff/compaction.js";

/**
 * Fifth review, R02: only an agent's own, distinctive continuation structure confirms a compaction.
 * Generic headings, envelope wording quoted inside an ordinary request, arbitrary XML-style kept
 * messages and substantive replies in front of the summary stay advisory (no_summary_marker).
 */

const system = "You are Claude Code, Anthropic's official CLI for Claude.";
const tools = [{ name: "Bash", description: "Run a shell command.", input_schema: { type: "object" } }];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `step ${i}: worked on the login flow` }));
const prev = { model: "claude-sonnet-4-5", system, tools, messages: history(12) };
const gapsOf = (messages: unknown[]) => detectCompaction("anthropic", prev, { model: "claude-sonnet-4-5", system, tools, messages })?.gaps ?? null;

describe("R02: ordinary requests are never confirmed compactions", () => {
  it("a generic summary heading", () => {
    expect(gapsOf([{ role: "user", content: "Summary of my work schedule for Monday, please." }])).toContain("no_summary_marker");
    expect(gapsOf([{ role: "user", content: "Summary of the conversation so far, please." }])).toContain("no_summary_marker");
  });

  it("agent envelope wording quoted inside an ordinary request", () => {
    expect(gapsOf([{ role: "user", content: "Explain why another language model started to solve this problem." }])).toContain("no_summary_marker");
    expect(gapsOf([{ role: "user", content: 'Why does my log show "type":"compaction" and what does it mean?' }])).toContain("no_summary_marker");
  });

  it("an arbitrary XML-style kept message followed by a substantive reply", () => {
    const task = { role: "user", content: "<task>Fix login</task>" };
    const reply = { role: "assistant", content: "I changed the session check in auth.ts." };
    const shape = detectCompaction(
      "anthropic",
      { model: "claude-sonnet-4-5", system, tools, messages: [task, reply, ...history(12)] },
      {
        model: "claude-sonnet-4-5",
        system,
        tools,
        messages: [task, reply, { role: "user", content: "This session is being continued from a previous conversation that ran out of context. Summary: login fixed." }],
      }
    );
    expect(shape?.keptMessages).toBe(2);
    expect(shape?.gaps).toContain("no_summary_marker");
  });
});

describe("R02: agents' own continuation structures still confirm", () => {
  it("Claude Code's continuation message, also behind a leading system-reminder part", () => {
    const text = "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: login fixed.";
    expect(gapsOf([{ role: "user", content: text }])).toEqual([]);
    expect(
      gapsOf([{ role: "user", content: [{ type: "text", text: "<system-reminder>cwd /repo</system-reminder>" }, { type: "text", text }] }])
    ).toEqual([]);
  });

  it("Codex: the environment context item in front of its summary", () => {
    const env = { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd=/repo</environment_context>" }] };
    const work = Array.from({ length: 10 }, (_, i) => ({ type: "function_call_output", call_id: `c${i}`, output: `out ${i}` }));
    const summary = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Another language model started to solve this problem and produced a summary of its thinking process: done." }],
    };
    const shape = detectCompaction("openai", { model: "gpt-5.4", instructions: "x", tools, input: [env, ...work] }, { model: "gpt-5.4", instructions: "x", tools, input: [env, summary] });
    expect(shape?.gaps).toEqual([]);
  });

  it("Gemini CLI: its setup message and short acknowledgement in front of the state snapshot", () => {
    const setup = { role: "user", parts: [{ text: "This is the Gemini CLI. We are setting up the context for our chat." }] };
    const ack = { role: "model", parts: [{ text: "Got it. Thanks for the context!" }] };
    const contents = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `step ${i}` }] }));
    const shape = detectCompaction(
      "gemini",
      { systemInstruction: { parts: [{ text: "s" }] }, contents: [setup, ack, ...contents] },
      { systemInstruction: { parts: [{ text: "s" }] }, contents: [setup, ack, { role: "user", parts: [{ text: "<state_snapshot>done</state_snapshot>" }] }] }
    );
    expect(shape?.gaps).toEqual([]);
  });

  it("a Responses compaction item is recognized by its type, not by text that mentions it", () => {
    const work = Array.from({ length: 10 }, (_, i) => ({ type: "function_call_output", call_id: `c${i}`, output: `out ${i}` }));
    const shape = detectCompaction(
      "openai",
      { model: "gpt-5.4", instructions: "x", tools, input: work },
      { model: "gpt-5.4", instructions: "x", tools, input: [{ type: "compaction", encrypted_content: "abc" }] }
    );
    expect(shape?.gaps).toEqual([]);
  });
});
