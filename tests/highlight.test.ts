import { describe, expect, it } from "vitest";
import { highlightSnippetAt } from "../src/diff/highlight.js";

describe("highlightSnippetAt", () => {
  it("highlights only the changed tool name, not the unchanged text after it", () => {
    const prev = '{"name":"mcp_github_get_pr","description":"Fetch a PR"}';
    const curr = '{"name":"mcp_github_list_issues","description":"List issues"}';
    const p = highlightSnippetAt(prev, curr);
    const c = highlightSnippetAt(curr, prev);
    expect(p.changed).toBe("get_pr");
    expect(c.changed).toBe("list_issues");
    expect(p.rest.startsWith('","description"')).toBe(true);
  });

  it("highlights a single changed digit in a timestamp", () => {
    const p = highlightSnippetAt("Current time: 10:00\"", "Current time: 10:01\"");
    expect(p.changed).toBe("0");
    expect(p.prefix).toBe("Current time: 10:0");
  });

  it("highlights the inserted text when the divergence is a delimiter (L1: only what changed)", () => {
    const p = highlightSnippetAt('{"a":1,"b":2}', '{"a":1}');
    expect(p.changed).toBe(',"b":2');
  });

  it("caps very long changed runs", () => {
    const long = "x".repeat(500);
    const p = highlightSnippetAt(`"${long}"`, '"y"');
    expect(p.changed.length).toBeLessThanOrEqual(64);
    expect(p.prefix + p.changed + p.rest).toBe(`"${long}"`);
  });

  it("respects an explicit offset", () => {
    const p = highlightSnippetAt("abc def", "abc xyz", 4);
    expect(p.prefix).toBe("abc ");
    expect(p.changed).toBe("def");
  });
});
