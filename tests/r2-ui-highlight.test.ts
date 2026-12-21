import { describe, expect, it } from "vitest";
import { snippetDiffs } from "../ui/src/labels.js";

describe("inspector snippets use both highlight offsets", () => {
  it("the shorter side of an insertion highlights nothing and the longer side the inserted text", () => {
    const { prev, curr } = snippetDiffs({
      prevSnippet: '{"a":1}',
      currSnippet: '{"a":1,"b":2}',
      prevHighlightOffset: 6,
      currHighlightOffset: 6,
    });
    expect(prev).toEqual({ prefix: '{"a":1', changed: "", rest: "}" });
    expect(curr.changed).toBe(',"b":2');
  });

  it("windows that are not aligned use each side's own offset", () => {
    // Without the other side's offset the windows look unrelated and the whole token is marked.
    const { prev, curr } = snippetDiffs({
      prevSnippet: '...{"k":"abXcd"}',
      currSnippet: '{"k":"abYcd"}',
      prevHighlightOffset: 11,
      currHighlightOffset: 8,
    });
    expect(prev).toEqual({ prefix: '...{"k":"ab', changed: "X", rest: 'cd"}' });
    expect(curr).toEqual({ prefix: '{"k":"ab', changed: "Y", rest: 'cd"}' });
  });
});
