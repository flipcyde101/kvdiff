import { describe, expect, it } from "vitest";
import { highlightSnippetAt } from "../src/diff/highlight.js";

describe("L1: highlight only what changed", () => {
  it("a one-character substitution highlights that character, not the rest of the token", () => {
    expect(highlightSnippetAt("abXcd", "abYcd").changed).toBe("X");
    expect(highlightSnippetAt("abYcd", "abXcd").changed).toBe("Y");
    expect(highlightSnippetAt("abXcd", "abYcd")).toEqual({ prefix: "ab", changed: "X", rest: "cd" });
  });

  it("an insertion highlights the inserted text on one side and nothing on the other", () => {
    expect(highlightSnippetAt('{"a":1,"b":2}', '{"a":1}').changed).toBe(',"b":2');
    expect(highlightSnippetAt('{"a":1}', '{"a":1,"b":2}')).toEqual({ prefix: '{"a":1', changed: "", rest: "}" });
  });

  it("uses both offsets when the snippets are not aligned windows", () => {
    // Different context lengths before the divergence: the offsets say where each side changes.
    const p = highlightSnippetAt('..."model":"m1","x":1', '"model":"m2","x":1', 13, 10);
    expect(p).toMatchObject({ prefix: '..."model":"m', changed: "1" });
  });

  it("never splits a surrogate pair", () => {
    const p = highlightSnippetAt("ok 😀 end", "ok 😃 end");
    expect(p.changed).toBe("😀");
    expect(p.prefix).toBe("ok ");
    const q = highlightSnippetAt("ok 😀 end", "ok 😃 end", 4);
    expect(q.changed).toBe("😀");
  });

  it("falls back to the token rule when the two sides never line up again", () => {
    const p = highlightSnippetAt('"name":"alpha_one"', '"name":"bravo"');
    expect(p.prefix + p.changed + p.rest).toBe('"name":"alpha_one"');
    expect(p.changed.length).toBeGreaterThan(0);
  });
});

describe("R15: both sides of a repetitive change get one consistent pair", () => {
  it("ABABA against BABAB highlights one insertion, the same pair from either side", () => {
    const left = highlightSnippetAt("ABABA", "BABAB");
    const right = highlightSnippetAt("BABAB", "ABABA");
    expect(left.changed + right.changed).not.toBe("");
    expect(left).toEqual({ prefix: "", changed: "", rest: "ABABA" });
    expect(right).toEqual({ prefix: "", changed: "B", rest: "ABAB" });
  });
});
