import { describe, expect, it } from "vitest";
import { byteOffsetToJsonPath } from "../src/diff/jsonpath.js";

/**
 * Seventh review, N32: an offset on the whitespace in front of a string or number was not matched
 * to that value, so the walk went on to the next comma and reported the wrong member.
 */

const at = (json: string, offset: number) => byteOffsetToJsonPath(Buffer.from(json, "utf8"), offset);

describe("N32: an offset on whitespace belongs to the value around it", () => {
  it("the reviewer's inputs", () => {
    expect(at('{"a": 1, "b": 2}', 5)).toBe("$.a");
    expect(at('["x", "y", "z"]', 5)).toBe("$[1]");
  });

  it("between a colon and its value, for every kind of value", () => {
    expect(at('{"a":  "text", "b": 2}', 5)).toBe("$.a");
    expect(at('{"a":  true, "b": 2}', 5)).toBe("$.a");
    expect(at('{"a":  {"c": 1}, "b": 2}', 5)).toBe("$.a");
    expect(at('{"a":  [1], "b": 2}', 5)).toBe("$.a");
  });

  it("after a value, in front of the comma or the closing bracket", () => {
    expect(at('{"a": 1 , "b": 2}', 7)).toBe("$.a");
    expect(at('{"a": 1 }', 7)).toBe("$.a");
    expect(at('[1 , 2]', 2)).toBe("$[0]");
    expect(at('["x" ]', 4)).toBe("$[0]");
  });

  it("in front of the next member or element", () => {
    expect(at('{"a": 1,  "b": 2}', 8)).toBe("$");
    expect(at('[1,  2]', 3)).toBe("$[1]");
    expect(at('{ "a": 1}', 1)).toBe("$");
  });

  it("nested and multi-line bodies", () => {
    const json = '{\n  "messages": [\n    {"role": "user"},\n    {"role":   "assistant"}\n  ]\n}';
    const gap = json.indexOf('"assistant"') - 2;
    expect(json[gap]).toBe(" ");
    expect(at(json, gap)).toBe("$.messages[1].role");
    // The indentation in front of the second message.
    expect(at(json, json.indexOf('{"role":   "assistant"}') - 1)).toBe("$.messages[1]");
  });

  it("offsets on a value itself are unchanged", () => {
    expect(at('{"a": 1, "b": 2}', 6)).toBe("$.a");
    expect(at('{"a": 1, "b": 2}', 14)).toBe("$.b");
    expect(at('["x", "y", "z"]', 6)).toBe("$[1]");
    expect(at('{"a": 1, "b": 2}', 0)).toBe("$");
    expect(at('  {"a": 1}', 0)).toBe("$");
    expect(at('{"a": 1}  ', 9)).toBe("$");
  });
});
