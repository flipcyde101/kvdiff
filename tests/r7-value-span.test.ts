import { describe, expect, it } from "vitest";
import { locateValueSpan } from "../src/diff/sections.js";

/**
 * Seventh review, N27: locateValueSpan() walked an array without checking that each step moved
 * forward. The review reports a hang; the walk does end (the index is counted up on every pass),
 * but on an element that is no JSON value (`[}`) it stepped in place once per index and then
 * returned an empty span for an element that does not exist. A malformed array now has no span.
 */

/**
 * A buffer that fails the test, instead of hanging it, when a scan stops advancing: every indexed
 * read is counted against a budget far above what these inputs need.
 */
function bounded(text: string, budget = 10_000): Buffer {
  const buf = Buffer.from(text, "utf8");
  let reads = 0;
  return new Proxy(buf, {
    get(target, prop) {
      if (typeof prop === "string" && /^\d+$/.test(prop) && ++reads > budget) {
        throw new Error(`scan did not terminate within ${budget} reads of ${JSON.stringify(text)}`);
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

const text = (raw: string, path: Array<string | number>): string | null => {
  const span = locateValueSpan(bounded(raw), path);
  return span ? raw.slice(span.start, span.end) : null;
};

describe("N27: locateValueSpan gives no span inside a malformed array", () => {
  it("an element that is no value ends the search (the reviewer's inputs)", () => {
    expect(locateValueSpan(bounded("[}"), [1])).toBeNull();
    expect(locateValueSpan(bounded('{"a":[1}'), ["a", 2])).toBeNull();
  });

  it("other malformed arrays give no span either", () => {
    expect(locateValueSpan(bounded("[,1]"), [1])).toBeNull();
    expect(locateValueSpan(bounded("[1 2]"), [1])).toBeNull();
    expect(locateValueSpan(bounded("[1,"), [1])).toBeNull();
    expect(locateValueSpan(bounded("[1,]"), [1])).toBeNull();
    expect(locateValueSpan(bounded("[:]"), [1])).toBeNull();
    expect(locateValueSpan(bounded('{"a":[{"b":1}}'), ["a", 1])).toBeNull();
  });

  it("well-formed arrays are read as before", () => {
    expect(text("[1, 2, 3]", [2])).toBe("3");
    expect(text("[ 1 ,\n 2 ]", [1])).toBe("2");
    expect(text('[[], {}, "x,]"]', [2])).toBe('"x,]"');
    expect(text('{"a":[{"b":[10,{"c":"d"}]}]}', ["a", 0, "b", 1, "c"])).toBe('"d"');
    expect(text("[1,2]", [0])).toBe("1");
    expect(locateValueSpan(bounded("[]"), [0])).toBeNull();
    expect(locateValueSpan(bounded("[1,2]"), [2])).toBeNull();
  });
});
