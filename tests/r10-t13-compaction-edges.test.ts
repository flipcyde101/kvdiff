import { describe, expect, it } from "vitest";
import { detectCompaction } from "../src/diff/compaction.js";

/**
 * Neon T13. (1) A Gemini request may carry both spellings of a container. A camelCase
 * generationConfig without a schema must not hide a snake_case generation_config's response schema,
 * nor an empty cachedContent a snake_case cached_content: each still changes the context and still
 * leaves the kept part unbounded. (2) A Claude Code request with no tools and only its billing line in
 * the system prompt keeps nothing in front of the summary (the line follows the summary and
 * changed with it): its kept bound is 0, not the billing line's bytes.
 */

const t = { role: "user", parts: [{ text: "Fix login." }] };
const turns = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `step ${i}` }] }));
const snap = { role: "user", parts: [{ text: "<state_snapshot>done</state_snapshot>" }] };
const gem = (extra: Record<string, unknown>, contents: unknown[]) => ({ ...extra, contents });

describe("T13: Gemini dual spellings", () => {
  it("a snake_case response schema beside a camelCase config", () => {
    const cfg = (type: string) => ({ generationConfig: { temperature: 0 }, generation_config: { response_schema: { type } } });
    const changed = detectCompaction("gemini", gem(cfg("OBJECT"), [t, ...turns]), gem(cfg("ARRAY"), [snap]));
    expect(changed?.gaps).toContain("context_changed");
    const same = detectCompaction("gemini", gem(cfg("OBJECT"), [t, ...turns]), gem(cfg("OBJECT"), [snap]));
    expect(same?.gaps).not.toContain("context_changed");
    expect(same?.keptTokenBound).toBeNull();
  });

  it("a snake_case context cache beside an empty camelCase one", () => {
    const c = (name: string) => ({ cachedContent: "", cached_content: name });
    expect(detectCompaction("gemini", gem(c("cachedContents/a"), [t, ...turns]), gem(c("cachedContents/b"), [snap]))?.gaps).toContain("context_changed");
    expect(detectCompaction("gemini", gem(c("cachedContents/a"), [t, ...turns]), gem(c("cachedContents/a"), [snap]))?.keptTokenBound).toBeNull();
  });

  it("control: one spelling alone is read as before", () => {
    const s = detectCompaction("gemini", gem({ generationConfig: { temperature: 0 } }, [t, ...turns]), gem({ generationConfig: { temperature: 0 } }, [snap]));
    expect(s?.gaps).toEqual([]);
    expect(s?.keptTokenBound).not.toBeNull();
  });
});

describe("T13: a billing line alone keeps nothing", () => {
  const CC = "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: done.";
  const billing = (suffix: string) => ({ type: "text", text: `x-anthropic-billing-header: cc_version=2.1.332.${suffix}; cc_entrypoint=sdk-cli;` });
  const hist = [{ role: "user", content: "Fix login." }, ...Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "assistant" : "user", content: `Step ${i}.` }))];
  const body = (suffix: string, messages: unknown[], extra: Record<string, unknown> = {}) => ({ model: "claude-sonnet-4-5", system: [billing(suffix)], messages, ...extra });

  it("no tools and a changed billing line: bound 0", () => {
    const s = detectCompaction("anthropic", body("aaa", hist), body("bbb", [{ role: "user", content: CC }]));
    expect(s?.gaps).toEqual([]);
    expect(s?.keptTokenBound).toBe(0);
  });

  it("control: with tools in front the bound is positive", () => {
    const tools = [{ name: "bash", description: "Run.", input_schema: { type: "object" } }];
    const s = detectCompaction("anthropic", body("aaa", hist, { tools }), body("bbb", [{ role: "user", content: CC }], { tools }));
    expect(s?.keptTokenBound).toBeGreaterThan(0);
  });
});
