import { describe, expect, it } from "vitest";
import { extractConversationFingerprint, compareHistory, encodeHistory } from "../src/diff/thread.js";
import { findSectionBreak } from "../src/diff/sections.js";
import { detectCompaction } from "../src/diff/compaction.js";
import { CC_SUMMARY_OPENING } from "./helpers/claude-code.js";

/**
 * The two forms in which Claude Code 2.1.332 sends what the provider reads as the same prompt:
 * - a message whose content is one text part, and the same text as a plain string (Anthropic renders
 *   a string as one text part), and
 * - system[0], a billing line (`x-anthropic-billing-header: cc_version=...; cc_entrypoint=...;`)
 *   whose value follows the first message.
 * kvdiff compares them as equal for linking and proof only, and only in these exact shapes.
 */

const fp = (body: unknown, provider: "anthropic" | "openai" = "anthropic") =>
  extractConversationFingerprint(provider, Buffer.from(JSON.stringify(body), "utf8"));
const ancestor = (before: unknown, after: unknown, provider: "anthropic" | "openai" = "anthropic") =>
  compareHistory(encodeHistory(fp(before, provider).history), fp(after, provider).history)?.ancestor ?? null;

const part = (text: string, breakpoint = false) => ({ type: "text", text, ...(breakpoint ? { cache_control: { type: "ephemeral" } } : {}) });
const billing = (suffix: string) => ({ type: "text", text: `x-anthropic-billing-header: cc_version=2.1.332.${suffix}; cc_entrypoint=sdk-cli;` });
const SYSTEM_TAIL = [part("You are a coding agent.", true), part("Follow the project's rules.", true)];
const sys = (suffix: string) => [billing(suffix), ...SYSTEM_TAIL];
const body = (messages: unknown[], system: unknown = sys("b5f")) => ({ model: "claude-opus-5-5", max_tokens: 100, system, tools: [], messages });

describe("a one-part text list and the equal plain string", () => {
  const first = [{ role: "user", content: [part("one", true)] }];
  const second = [{ role: "user", content: "one" }, { role: "assistant", content: [part("ok")] }, { role: "user", content: [part("two", true)] }];

  it("link: the request after a typed prompt continues the one that sent it as a list", () => {
    expect(ancestor(body(first), body(second))).toBe(true);
    expect(fp(body(first)).firstUserHash).toBe(fp(body(second)).firstUserHash);
  });

  it("is not a change in the section comparison", () => {
    const prev = Buffer.from(JSON.stringify(body(first)));
    const curr = Buffer.from(JSON.stringify(body(second)));
    expect(findSectionBreak("anthropic", prev, curr)).toMatchObject({ section: null, appendOnly: true });
  });

  it("a real change after an equal pair is still located in the bytes as sent", () => {
    const prev = body([...second, { role: "assistant", content: "ok" }]);
    const curr = body([{ role: "user", content: [part("one")] }, { role: "assistant", content: "ok" }, { role: "user", content: "TWO" }, { role: "assistant", content: "ok" }]);
    const br = findSectionBreak("anthropic", Buffer.from(JSON.stringify(prev)), Buffer.from(JSON.stringify(curr)));
    expect(br).toMatchObject({ section: "history", jsonPath: "$.messages[2].content" });
  });

  it("only that shape: two parts, another part type or another key on the part stay different", () => {
    const asString = [{ role: "user", content: "one two" }];
    expect(ancestor(body([{ role: "user", content: [part("one"), part(" two")] }]), body(asString))).toBe(false);
    expect(ancestor(body([{ role: "user", content: [{ type: "text", text: "one", citations: [] }] }]), body([{ role: "user", content: "one" }]))).toBe(false);
    expect(ancestor(body([{ role: "user", content: [{ type: "image", text: "one" }] }]), body([{ role: "user", content: "one" }]))).toBe(false);
    expect(ancestor(body([{ role: "user", content: [{ type: "text", text: 1 }] }]), body([{ role: "user", content: "1" }]))).toBe(false);
  });

  it("only on Anthropic, where a string is documented as one text part", () => {
    const chat = (messages: unknown[]) => ({ model: "gpt-5.4", messages });
    expect(ancestor(chat([{ role: "user", content: [part("one")] }]), chat([{ role: "user", content: "one" }, { role: "assistant", content: "ok" }]), "openai")).toBe(false);
  });

  it("the compaction detector compares the two forms as equal too", () => {
    const history = [
      { role: "user", content: [part("one")] }, { role: "assistant", content: "ok" },
      { role: "user", content: "two" }, { role: "assistant", content: "ok" },
      { role: "user", content: "three" }, { role: "assistant", content: "ok" },
    ];
    // Only the form of the first message changed: nothing was rewritten, so no compaction.
    expect(detectCompaction("anthropic", body(history), body([{ role: "user", content: "one" }, ...history.slice(1, 3)]))).toBeNull();
  });
});

describe("Claude Code's billing line in system[0]", () => {
  const msgs = [{ role: "user", content: "one" }];

  it("does not change the system prompt's hash, so a compaction can find its predecessor", () => {
    expect(fp(body(msgs, sys("b5f"))).systemHash).toBe(fp(body(msgs, sys("cf6"))).systemHash);
    expect(fp(body(msgs, sys("b5f"))).systemHash).not.toBe(fp(body(msgs, [billing("b5f"), part("You are another agent.")])).systemHash);
  });

  it("matches only its known shape, and only as system[0]", () => {
    const hash = (system: unknown) => fp(body(msgs, system)).systemHash;
    const line = (text: string) => [{ type: "text", text }, ...SYSTEM_TAIL];
    // Same shape, other value: one hash.
    expect(hash(line("x-anthropic-billing-header: cc_version=2.1.332.b5f; cc_entrypoint=cli; cch=00000;"))).toBe(hash(sys("cf6")));
    // Not the shape: free text after the prefix, no cc_version first, a trailing remark, extra keys on the block.
    for (const other of [
      line("x-anthropic-billing-header: anything at all"),
      line("x-anthropic-billing-header: cc_entrypoint=cli; cc_version=2.1.332.b5f;"),
      line("x-anthropic-billing-header: cc_version=2.1.332.b5f; cc_entrypoint=sdk-cli; and more"),
      [{ ...billing("b5f"), cache_control: { type: "ephemeral" } }, ...SYSTEM_TAIL],
      [{ type: "text", text: "Billing: x-anthropic-billing-header: cc_version=2.1.332.b5f;" }, ...SYSTEM_TAIL],
    ]) {
      expect(hash(other)).not.toBe(hash(SYSTEM_TAIL));
    }
    // In another position it is part of the system prompt.
    expect(hash([SYSTEM_TAIL[0], billing("b5f"), SYSTEM_TAIL[1]])).not.toBe(hash([SYSTEM_TAIL[0], billing("cf6"), SYSTEM_TAIL[1]]));
  });

  it("a changed billing line with a changed first message is not the break: the history is", () => {
    const prev = body([{ role: "user", content: "one" }, { role: "assistant", content: "ok" }], sys("b5f"));
    const curr = body([{ role: "user", content: "summary" }], sys("cf6"));
    expect(findSectionBreak("anthropic", Buffer.from(JSON.stringify(prev)), Buffer.from(JSON.stringify(curr)))?.section).toBe("history");
  });

  it("a changed billing line with the same first message stays a system prompt change", () => {
    const prev = body([{ role: "user", content: "one" }], sys("b5f"));
    const curr = body([{ role: "user", content: "one" }, { role: "assistant", content: "ok" }, { role: "user", content: "two" }], sys("cf6"));
    expect(findSectionBreak("anthropic", Buffer.from(JSON.stringify(prev)), Buffer.from(JSON.stringify(curr)))).toMatchObject({
      section: "system",
      jsonPath: "$.system[0].text",
    });
  });

  it("another system change in the same request is still found, at its own place", () => {
    const prev = body([{ role: "user", content: "one" }], sys("b5f"));
    const curr = body([{ role: "user", content: "summary" }], [billing("cf6"), SYSTEM_TAIL[0], part("Other rules.")]);
    expect(findSectionBreak("anthropic", Buffer.from(JSON.stringify(prev)), Buffer.from(JSON.stringify(curr)))).toMatchObject({
      section: "system",
      jsonPath: "$.system[2].text",
    });
  });

  describe("at a compaction", () => {
    const history = Array.from({ length: 8 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `message ${i}` }));
    const after = [{ role: "user", content: `${CC_SUMMARY_OPENING}\nThe user asked for short replies.` }, { role: "user", content: "four" }];

    it("does not hide it: no changed-context gap", () => {
      const shape = detectCompaction("anthropic", body(history, sys("b5f")), body(after, sys("cf6")));
      expect(shape?.gaps).toEqual([]);
    });

    it("any other system change still is one", () => {
      const shape = detectCompaction("anthropic", body(history, sys("b5f")), body(after, [billing("cf6"), SYSTEM_TAIL[0]]));
      expect(shape?.gaps).toContain("context_changed");
    });

    it("a billing line that appears or goes away is a change", () => {
      expect(detectCompaction("anthropic", body(history, SYSTEM_TAIL), body(after, sys("cf6")))?.gaps).toContain("context_changed");
      expect(detectCompaction("anthropic", body(history, sys("b5f")), body(after, SYSTEM_TAIL))?.gaps).toContain("context_changed");
    });

    it("the kept part's size bound still counts the line's bytes", () => {
      const withLine = detectCompaction("anthropic", body(history, sys("b5f")), body(after, sys("cf6")))!;
      const without = detectCompaction("anthropic", body(history, SYSTEM_TAIL), body(after, SYSTEM_TAIL))!;
      expect(withLine.keptPrefixBytes).toBeGreaterThan(without.keptPrefixBytes);
    });
  });
});
