import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/*
 * Astra round 9 H8 (residual): Chat's legacy `functions` list was an unchecked setting, so a
 * definition such as `{"name":""}` passed the closed table. It is now checked like a function
 * tool, entry by entry. Each refused shape is forwarded byte-for-byte with every heal option on;
 * each supported shape still heals.
 */

const chatRequest = (clock: string, functions: string) =>
  `{"model":"m","messages":[{"role":"system","content":"Current time: ${clock}"},{"role":"user","content":"hi"}],"functions":${functions},` +
  `"tools":[{"type":"function","function":{"name":"z"}},{"type":"function","function":{"name":"a"}}]}`;

function healAll(functions: string) {
  const body = chatRequest("09:05", functions);
  const res = healRequestPayload("openai", Buffer.from(body, "utf8"), {
    operation: "openai.chat",
    sortTools: true,
    cacheKey: "kvdiff-k",
    healTimestamps: true,
    baselineBody: chatRequest("09:00", functions),
  });
  return { body, res };
}

const REFUSED: Array<[string, string, RegExp]> = [
  ["a legacy function with an empty name (the reviewer's example)", '[{"name":""}]', /^functions\[0\]\.name is not a nonempty string$/],
  ["a legacy function without a name", '[{"description":"d"}]', /^functions\[0\] has no name$/],
  ["a legacy function list holding a number", "[7]", /^functions\[0\] is not an object$/],
  ["a legacy functions member that is not a list", '{"name":"f"}', /^functions is not a list$/],
  ["an unknown member on a legacy function", '[{"name":"f","x_note":"n"}]', /^functions\[0\] has an unsupported member$/],
  ["schema parameters that are not an object", '[{"name":"f","parameters":"s"}]', /^functions\[0\]\.parameters is not an object$/],
  ["a legacy function that names a member twice", '[{"name":"f","name":"g"}]', /^functions\[0\] has duplicate keys$/],
];

describe("Astra r9 H8: Chat's legacy functions are checked entry by entry", () => {
  it.each(REFUSED)("%s is forwarded byte-for-byte", (_label, functions, reason) => {
    const { body, res } = healAll(functions);
    expect(res.body.equals(Buffer.from(body, "utf8"))).toBe(true);
    expect(res.changes).toEqual([]);
    expect(res.skipped).toMatch(reason);
    expect(res.skipped).not.toMatch(/09:0|x_note/);
  });

  it.each([
    ["legacy functions with name, description and parameters", '[{"name":"lookup","description":"Look up","parameters":{"type":"object"}}]'],
    ["an empty legacy function list", "[]"],
  ])("control: %s still heals", (_label, functions) => {
    const { res } = healAll(functions);
    expect(res.skipped).toBeUndefined();
    expect(res.changes).toContain("pinned volatile system timestamp to baseline");
    expect(res.changes).toContain("reordered 2 tool definitions by name");
    expect(res.changes).toContain("injected stable prompt_cache_key (kvdiff-k)");
  });
});
