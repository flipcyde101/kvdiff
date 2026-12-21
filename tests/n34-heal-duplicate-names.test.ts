import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/*
 * N34, three gaps in how healing reads duplicated names.
 * 1. A nested duplicate key in the recorded baseline made the baseline's read throw, and the
 *    throw stopped ALL healing of the valid current request ("body could not be read safely"):
 *    tool sorting and the cache key were lost with the pin.
 * 2. Gemini parts and tool entries (the "closed" objects) were never checked for a key that
 *    appears twice.
 * 3. Gemini reads a field under its camelCase and its snake_case name. A body carrying both
 *    (`systemInstruction` and `system_instruction`) was accepted and only the first was pinned.
 */

const PINNED = "pinned volatile system timestamp to baseline";
const heal = (provider: "anthropic" | "openai" | "gemini", body: string, options: Parameters<typeof healRequestPayload>[2] = {}) => {
  const res = healRequestPayload(provider, Buffer.from(body, "utf8"), options);
  return { ...res, out: res.body.toString("utf8") };
};

const A_TOOLS = '"tools":[{"name":"zeta","input_schema":{"type":"object"}},{"name":"alpha","input_schema":{"type":"object"}}]';
const G_TOOLS = '"tools":[{"functionDeclarations":[{"name":"zeta"},{"name":"alpha"}]}]';
const G_CONTENTS = '"contents":[{"role":"user","parts":[{"text":"hi"}]}]';

describe("N34: a baseline that cannot be read safely costs the pin, not the rest of the healing", () => {
  it("Anthropic: a duplicate key inside a baseline system block", () => {
    const baseline = '{"model":"m","max_tokens":9,"system":[{"type":"text","text":"Current time: 09:00","text":"other"}],"messages":[{"role":"user","content":"hi"}]}';
    const current = `{"model":"m","max_tokens":9,"system":[{"type":"text","text":"Current time: 10:00"}],"messages":[{"role":"user","content":"hi"}],${A_TOOLS}}`;
    const res = heal("anthropic", current, { healTimestamps: true, baselineBody: baseline });
    expect(res.skipped).toBeUndefined();
    expect(res.changes).toEqual(["reordered 2 tool definitions by name"]);
    expect(res.out).toContain("Current time: 10:00");
    expect(res.out.indexOf('"alpha"')).toBeLessThan(res.out.indexOf('"zeta"'));
  });

  it("OpenAI chat: a duplicate role in a baseline system message keeps the cache key", () => {
    const baseline = '{"model":"gpt-5","messages":[{"role":"system","role":"system","content":"Current time: 09:00"},{"role":"user","content":"hi"}]}';
    const current = '{"model":"gpt-5","messages":[{"role":"system","content":"Current time: 10:00"},{"role":"user","content":"hi"}]}';
    const res = heal("openai", current, { healTimestamps: true, baselineBody: baseline, cacheKey: "kv-1" });
    expect(res.skipped).toBeUndefined();
    expect(res.changes).toEqual(["injected stable prompt_cache_key (kv-1)"]);
    expect(res.out).toContain('"prompt_cache_key":"kv-1"');
    expect(res.out).toContain("Current time: 10:00");
  });

  it("Gemini: a duplicate key inside a baseline system part", () => {
    const baseline = `{"systemInstruction":{"parts":[{"text":"Current time: 09:00","text":"other"}]},${G_CONTENTS}}`;
    const current = `{"systemInstruction":{"parts":[{"text":"Current time: 10:00"}]},${G_CONTENTS},${G_TOOLS}}`;
    const res = heal("gemini", current, { healTimestamps: true, baselineBody: baseline });
    expect(res.skipped).toBeUndefined();
    expect(res.changes).toEqual(["reordered 2 Gemini function declarations by name"]);
    expect(res.out).toContain("Current time: 10:00");
  });

  it("a baseline that carries both names of the system instruction is not pinned against", () => {
    // Which of the two instructions the provider read is not known, so neither is a baseline.
    const baseline = `{"systemInstruction":{"parts":[{"text":"Current time: 09:00"}]},"system_instruction":{"parts":[{"text":"Current time: 08:00"}]},${G_CONTENTS}}`;
    const current = `{"systemInstruction":{"parts":[{"text":"Current time: 10:00"}]},${G_CONTENTS}}`;
    const res = heal("gemini", current, { healTimestamps: true, baselineBody: baseline });
    expect(res.changes).toEqual([]);
    expect(res.out).toBe(current);
  });

  it("control: a readable baseline is still pinned against", () => {
    const baseline = `{"systemInstruction":{"parts":[{"text":"Current time: 09:00"}]},${G_CONTENTS}}`;
    const current = `{"systemInstruction":{"parts":[{"text":"Current time: 10:00"}]},${G_CONTENTS}}`;
    const res = heal("gemini", current, { healTimestamps: true, baselineBody: baseline });
    expect(res.changes).toEqual([PINNED]);
    expect(res.out).toBe(baseline);
  });
});

describe("N34: a Gemini part or tool entry that names a key twice is left alone", () => {
  const cases: Array<[string, string, string]> = [
    ["a part with thought twice", `{"contents":[{"role":"model","parts":[{"text":"x","thought":true,"thought":false}]}],${G_TOOLS}}`, "contents[0].parts[0] has duplicate keys"],
    ["a tool entry with googleSearch twice", `{${G_CONTENTS},"tools":[{"functionDeclarations":[{"name":"zeta"},{"name":"alpha"}]},{"googleSearch":{},"googleSearch":{"x":1}}]}`, "tools[1] has duplicate keys"],
    ["a tool entry with functionDeclarations twice", `{${G_CONTENTS},"tools":[{"functionDeclarations":[{"name":"zeta"},{"name":"alpha"}],"functionDeclarations":[{"name":"b"},{"name":"a"}]}]}`, "tools[0] has duplicate keys"],
    ["a system part with thoughtSignature twice", `{"systemInstruction":{"parts":[{"text":"x","thoughtSignature":"a","thoughtSignature":"b"}]},${G_CONTENTS},${G_TOOLS}}`, "systemInstruction.parts[0] has duplicate keys"],
  ];
  for (const [name, body, reason] of cases) {
    it(name, () => {
      const res = heal("gemini", body);
      expect(res.skipped).toBe(reason);
      expect(res.changes).toEqual([]);
      expect(res.out).toBe(body);
    });
  }
});

describe("N34: a Gemini object that carries both names of one field is left alone", () => {
  const cases: Array<[string, string, string]> = [
    [
      "systemInstruction and system_instruction",
      `{"systemInstruction":{"parts":[{"text":"Current time: 10:00"}]},"system_instruction":{"parts":[{"text":"Current time: 10:00"}]},${G_CONTENTS},${G_TOOLS}}`,
      "body has both systemInstruction and system_instruction",
    ],
    [
      "functionDeclarations and function_declarations in one tool entry",
      `{${G_CONTENTS},"tools":[{"functionDeclarations":[{"name":"zeta"},{"name":"alpha"}],"function_declarations":[{"name":"b"},{"name":"a"}]}]}`,
      "tools[0] has both functionDeclarations and function_declarations",
    ],
    [
      "thoughtSignature and thought_signature in one part",
      `{"contents":[{"role":"model","parts":[{"text":"x","thought_signature":"a","thoughtSignature":"b"}]}],${G_TOOLS}}`,
      "contents[0].parts[0] has both thought_signature and thoughtSignature",
    ],
    [
      "mimeType and mime_type in one blob",
      `{"contents":[{"role":"user","parts":[{"inlineData":{"data":"AA==","mimeType":"image/png","mime_type":"image/jpeg"}}]}],${G_TOOLS}}`,
      "contents[0].parts[0].inlineData has both mimeType and mime_type",
    ],
    [
      "a root field healing does not read (generationConfig and generation_config)",
      `{${G_CONTENTS},"generationConfig":{"temperature":0},"generation_config":{"temperature":1},${G_TOOLS}}`,
      // Round 8: the table names both spellings of every setting, so the reason may name them.
      "body has both generationConfig and generation_config",
    ],
  ];
  for (const [name, body, reason] of cases) {
    it(name, () => {
      const res = heal("gemini", body, {
        healTimestamps: true,
        baselineBody: `{"systemInstruction":{"parts":[{"text":"Current time: 09:00"}]},${G_CONTENTS}}`,
      });
      expect(res.skipped).toBe(reason);
      expect(res.changes).toEqual([]);
      expect(res.out).toBe(body);
    });
  }

  it("control: either spelling alone is healed as before", () => {
    for (const key of ["systemInstruction", "system_instruction"]) {
      const baseline = `{"${key}":{"parts":[{"text":"Current time: 09:00"}]},${G_CONTENTS}}`;
      const current = `{"${key}":{"parts":[{"text":"Current time: 10:00"}]},${G_CONTENTS},"tools":[{"function_declarations":[{"name":"zeta"},{"name":"alpha"}]},{"google_search":{}}]}`;
      const res = heal("gemini", current, { healTimestamps: true, baselineBody: baseline });
      expect(res.skipped, key).toBeUndefined();
      expect(res.changes, key).toEqual(["reordered 2 Gemini function declarations by name", PINNED]);
    }
  });

  it("other providers keep their own names: an OpenAI body may carry fooBar and foo_bar", () => {
    // Round 8 (H8): the root is a closed table, so the two names sit inside a setting kvdiff never reads.
    const body = '{"model":"gpt-5","metadata":{"fooBar":"1","foo_bar":"2"},"messages":[{"role":"user","content":"hi"}]}';
    const res = heal("openai", body, { cacheKey: "kv-1" });
    expect(res.skipped).toBeUndefined();
    expect(res.changes).toEqual(["injected stable prompt_cache_key (kv-1)"]);
  });
});
