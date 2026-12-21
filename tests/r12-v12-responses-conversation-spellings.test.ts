import { describe, expect, it } from "vitest";
import { detectCompaction } from "../src/diff/compaction.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";

/*
 * Neon round 6 V12 and Astra round 12 B12-01 (U14 residual): the fingerprint reads a Responses
 * `conversation` given as "conv_A" or { id: "conv_A" } as the same server conversation, and null as
 * none; the compaction check compared the raw values, so an equivalent spelling became a
 * `context_changed` gap, the candidate was rejected and --fail-on-compaction passed. Both now read
 * the value through one helper; a malformed or blank value is still compared as written.
 */

const work = Array.from({ length: 10 }, (_, i) => ({ type: "function_call_output", call_id: `c${i}`, output: `out ${i}` }));
const summary = {
  type: "message",
  role: "user",
  content: [{ type: "input_text", text: "Another language model started to solve this problem and produced a summary of its thinking process: done." }],
};
const body = (conversation: unknown, input: unknown[]) => ({
  model: "gpt-5.4",
  instructions: "You are Codex.",
  ...(conversation === undefined ? {} : { conversation }),
  input,
});
const key = (b: unknown) => extractConversationFingerprint("openai", Buffer.from(JSON.stringify(b), "utf8")).explicitKey;

describe("V12/B12-01: equivalent conversation spellings are the same context", () => {
  const same: Array<[string, unknown, unknown]> = [
    ["string then object", "conv_A", { id: "conv_A" }],
    ["object then string", { id: "conv_A" }, "conv_A"],
    ["padded id", " conv_A ", { id: "conv_A" }],
    ["omitted then null", undefined, null],
    ["null then omitted", null, undefined],
  ];
  for (const [label, a, b] of same) {
    it(label, () => {
      expect(key(body(a, work))).toBe(key(body(b, [summary])));
      expect(detectCompaction("openai", body(a, work), body(b, [summary]))?.gaps).not.toContain("context_changed");
    });
  }

  it("null is no conversation: the kept part stays bounded", () => {
    const s = detectCompaction("openai", body(undefined, work), body(null, [summary]));
    expect(s?.gaps).toEqual([]);
    expect(s?.keptTokenBound).not.toBeNull();
  });

  it("control: another conversation, or a blank or malformed one, still changes the context", () => {
    expect(detectCompaction("openai", body("conv_A", work), body({ id: "conv_B" }, [summary]))?.gaps).toContain("context_changed");
    expect(detectCompaction("openai", body("conv_A", work), body("", [summary]))?.gaps).toContain("context_changed");
    expect(detectCompaction("openai", body("", work), body({ id: "" }, [summary]))?.gaps).toContain("context_changed");
    expect(detectCompaction("openai", body("conv_A", work), body({ id: 7 }, [summary]))?.gaps).toContain("context_changed");
    expect(detectCompaction("openai", body("conv_A", work), body("conv_A", [summary]))?.keptTokenBound).toBeNull();
  });
});
