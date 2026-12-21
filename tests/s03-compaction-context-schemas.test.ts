import { describe, expect, it } from "vitest";
import { detectCompaction } from "../src/diff/compaction.js";
import { findSectionBreak } from "../src/diff/sections.js";
import type { ProviderKind } from "../src/types.js";

/**
 * Neon S03, Astra B9-01: an output schema and OpenAI Chat's legacy `functions` and
 * `web_search_options` render in front of the history. They are part of the compaction's context
 * (a change to them is context_changed), and the kept part's token bound is unknown while they are
 * sent (their rendered size is the provider's).
 */

const CC_OPENING = "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: ";
const CODEX_OPENING = "Another language model started to solve this problem and produced a summary of its thinking process: done.";
const history = (n: number, reply = "assistant") =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : reply, content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests.` }));
const schema = { type: "json_schema", json_schema: { name: "result", schema: { type: "object", properties: { ok: { type: "boolean" } } } } };

function shape(provider: ProviderKind, prev: Record<string, unknown>, curr: Record<string, unknown>) {
  const s = detectCompaction(provider, prev, curr);
  expect(s).not.toBeNull();
  return s!;
}

describe("Anthropic output schemas are context", () => {
  const summary = { role: "user", content: `${CC_OPENING}done.` };
  const forms: Record<string, (t: string) => unknown> = {
    output_format: (t) => ({ type: "json_schema", schema: { type: t } }),
    output_config: (t) => ({ effort: "low", format: { type: "json_schema", schema: { type: t } } }),
  };
  for (const [key, form] of Object.entries(forms)) {
    it(`a newly sent ${key} schema changes the context, and gives no bound`, () => {
      const s = shape("anthropic", { model: "m", messages: history(20) }, { model: "m", [key]: form("object"), messages: [summary] });
      expect(s.gaps).toContain("context_changed");
      expect(s.keptTokenBound).toBeNull();
    });

    it(`an unchanged ${key} schema keeps the context, still with no bound (never an empty kept part)`, () => {
      const extra = { [key]: form("object") };
      const s = shape("anthropic", { model: "m", ...extra, messages: history(20) }, { model: "m", ...extra, messages: [summary] });
      expect(s.gaps).not.toContain("context_changed");
      expect(s.keptTokenBound).toBeNull();
    });
  }

  it("a changed output_config schema changes the context", () => {
    const s = shape(
      "anthropic",
      { model: "m", system: "Be brief.", output_config: { format: { type: "json_schema", schema: { type: "object" } } }, messages: history(20) },
      { model: "m", system: "Be brief.", output_config: { format: { type: "json_schema", schema: { type: "array" } } }, messages: [summary] }
    );
    expect(s.gaps).toContain("context_changed");
  });

  it("output_config without a format (an effort setting) is no schema (Astra B9-01)", () => {
    const s = shape(
      "anthropic",
      { model: "m", system: "Be brief.", output_config: { effort: "low" }, messages: history(20) },
      { model: "m", system: "Be brief.", output_config: { effort: "high" }, messages: [summary] }
    );
    expect(s.gaps).not.toContain("context_changed");
    expect(s.keptTokenBound).not.toBeNull();
  });
});

describe("OpenAI output schemas, legacy functions and web search options are context", () => {
  const item = { role: "user", content: CODEX_OPENING };
  const sys = { role: "system", content: "You are Codex." };

  it("response_format added on Chat: context_changed, no bound", () => {
    const s = shape("openai", { model: "g", messages: [sys, ...history(12)] }, { model: "g", response_format: schema, messages: [sys, item] });
    expect(s.gaps).toContain("context_changed");
    expect(s.keptTokenBound).toBeNull();
  });

  it("response_format of type text is no schema, and an explicit null is none either", () => {
    for (const rf of [{ type: "text" }, null]) {
      const s = shape("openai", { model: "g", messages: [sys, ...history(12)] }, { model: "g", response_format: rf, messages: [sys, item] });
      expect(s.keptTokenBound).not.toBeNull();
    }
  });

  it("text.format on Responses: a changed schema changes the context", () => {
    const fmt = (name: string) => ({ format: { type: "json_schema", name, schema: { type: "object" } } });
    const s = shape("openai", { model: "g", instructions: "x", text: fmt("a"), input: history(12) }, { model: "g", instructions: "x", text: fmt("b"), input: [item] });
    expect(s.gaps).toContain("context_changed");
    expect(s.keptTokenBound).toBeNull();
  });

  it("a Responses text.verbosity setting alone is no schema", () => {
    const s = shape("openai", { model: "g", instructions: "x", text: { verbosity: "low" }, input: history(12) }, { model: "g", instructions: "x", text: { verbosity: "low" }, input: [item] });
    expect(s.gaps).not.toContain("context_changed");
    expect(s.keptTokenBound).not.toBeNull();
  });

  it("legacy Chat functions: a change is context_changed, and their presence gives no bound", () => {
    const fn = (description: string) => [{ name: "run_sql", description, parameters: { type: "object" } }];
    const changed = shape("openai", { model: "g", functions: fn("Run SQL."), messages: history(12) }, { model: "g", functions: fn("Run read-only SQL."), messages: [item] });
    expect(changed.gaps).toContain("context_changed");
    const same = shape("openai", { model: "g", functions: fn("Run SQL."), messages: history(12) }, { model: "g", functions: fn("Run SQL."), messages: [item] });
    expect(same.gaps).not.toContain("context_changed");
    expect(same.keptTokenBound).toBeNull();
  });

  it("web_search_options: a change is context_changed, and their presence gives no bound", () => {
    const s = shape("openai", { model: "g", messages: history(12) }, { model: "g", web_search_options: { search_context_size: "high" }, messages: [item] });
    expect(s.gaps).toContain("context_changed");
    expect(s.keptTokenBound).toBeNull();
  });
});

describe("Gemini response schemas are context", () => {
  const snap = { role: "user", parts: [{ text: "<state_snapshot>done</state_snapshot>" }] };
  const turns = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `step ${i}` }] }));
  it("a changed responseSchema changes the context, and gives no bound", () => {
    const gc = (t: string) => ({ generationConfig: { temperature: 0, responseSchema: { type: t } } });
    const s = shape("gemini", { ...gc("object"), contents: turns }, { ...gc("array"), contents: [snap] });
    expect(s.gaps).toContain("context_changed");
    expect(s.keptTokenBound).toBeNull();
  });

  it("other generation settings are not context", () => {
    const s = shape("gemini", { generationConfig: { temperature: 0 }, contents: turns }, { generationConfig: { temperature: 1 }, contents: [snap] });
    expect(s.gaps).not.toContain("context_changed");
  });
});

describe("legacy Chat functions are a tools section", () => {
  it("a changed function definition is located in tools", () => {
    const body = (description: string) => ({ model: "g", functions: [{ name: "run_sql", description, parameters: {} }], messages: [{ role: "user", content: "hi" }] });
    const prev = JSON.stringify(body("Run SQL."));
    const curr = JSON.stringify(body("Run read-only SQL."));
    const b = findSectionBreak("openai", Buffer.from(prev), Buffer.from(curr), JSON.parse(prev), JSON.parse(curr));
    expect(b?.section).toBe("tools");
    expect(b?.jsonPath).toMatch(/^\$\.functions/);
  });
});
