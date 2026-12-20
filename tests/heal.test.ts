import { describe, it, expect } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

describe("healRequestPayload (Review Focus #5)", () => {
  it("reorders shuffled Anthropic tools into byte-identical prefixes without touching schema key order", () => {
    const zTool = '{"name":"z_tool","input_schema":{"type":"object","properties":{"b":{"type":"string"},"a":{"type":"number"}}}}';
    const aTool = '{"name":"a_tool","input_schema":{"properties":{"x":{"type":"string","enum":["z","a","m"]}},"type":"object"}}';
    const messages =
      '[{"role":"user","content":[{"type":"text","text":"second?"},{"type":"text","text":"first!"}]},{"role":"assistant","content":"reply"}]';
    const reqA = Buffer.from(`{"model":"claude-sonnet-4-5","tools":[${zTool},${aTool}],"messages":${messages}}`, "utf8");
    const reqB = Buffer.from(`{"model":"claude-sonnet-4-5","tools":[${aTool},${zTool}],"messages":${messages}}`, "utf8");

    const healedA = healRequestPayload("anthropic", reqA);
    const healedB = healRequestPayload("anthropic", reqB);

    expect(healedA.body.equals(healedB.body)).toBe(true);
    expect(healedA.changes.length).toBeGreaterThan(0);
    // Already in order: forwarded untouched, nothing reported
    expect(healedB.body.equals(reqB)).toBe(true);
    expect(healedB.changes).toEqual([]);
    // Every tool keeps its exact original bytes (schema key order included)
    expect(healedA.body.toString("utf8")).toBe(
      `{"model":"claude-sonnet-4-5","tools":[${aTool},${zTool}],"messages":${messages}}`
    );
  });

  it("reorders Gemini / Antigravity tools[].functionDeclarations[] losslessly without reordering contents[] or parts[]", () => {
    const write = '{"name":"write_file","parameters":{"properties":{"b":{"type":"STRING"},"a":{"type":"STRING"}},"type":"OBJECT"}}';
    const read = '{"name":"read_file","parameters":{"type":"OBJECT","properties":{"path":{"type":"STRING"}}}}';
    const contents = '[{"role":"user","parts":[{"text":"step 2"},{"text":"step 1"}]}]';
    const reqA = Buffer.from(`{"tools":[{"functionDeclarations":[${write},${read}]}],"contents":${contents}}`, "utf8");
    const reqB = Buffer.from(`{"tools":[{"functionDeclarations":[${read},${write}]}],"contents":${contents}}`, "utf8");

    const healedA = healRequestPayload("gemini", reqA);
    const healedB = healRequestPayload("gemini", reqB);

    expect(healedA.body.equals(healedB.body)).toBe(true);
    expect(healedA.body.equals(reqB)).toBe(true);
    const parsed = JSON.parse(healedA.body.toString("utf8"));
    expect(parsed.contents[0].parts.map((p: { text: string }) => p.text)).toEqual(["step 2", "step 1"]);
  });

  it("Fix #10: preserves trailing Anthropic cache_control breakpoint and stays byte-identical on pretty-printed inputs", () => {
    const prettyUnsorted = Buffer.from(
      JSON.stringify(
        {
          model: "claude-sonnet-4-5",
          tools: [
            { name: "z_tool", description: "z" },
            { name: "a_tool", description: "a", cache_control: { type: "ephemeral" } },
          ],
          messages: [{ role: "user", content: "hi" }],
        },
        null,
        2
      ),
      "utf8"
    );
    const prettySorted = Buffer.from(
      JSON.stringify(
        {
          model: "claude-sonnet-4-5",
          tools: [
            { name: "a_tool", description: "a" },
            { name: "z_tool", description: "z", cache_control: { type: "ephemeral" } },
          ],
          messages: [{ role: "user", content: "hi" }],
        },
        null,
        2
      ),
      "utf8"
    );

    const h1 = healRequestPayload("anthropic", prettyUnsorted);
    const h2 = healRequestPayload("anthropic", prettySorted);

    expect(h1.body.equals(h2.body)).toBe(true);
    // Pretty formatting is preserved, not normalized to compact JSON
    expect(h2.body.equals(prettySorted)).toBe(true);
    expect(h2.changes).toEqual([]);
    const parsed = JSON.parse(h1.body.toString("utf8"));
    expect(parsed.tools[0].cache_control).toBeUndefined();
    expect(parsed.tools[1].cache_control).toEqual({ type: "ephemeral" });
  });

  it("moves a compact cache_control breakpoint onto the last sorted tool and keeps its original bytes", () => {
    const raw = Buffer.from(
      '{"tools":[{"name":"z","description":"Z"},{"name":"a","cache_control":{"type":"ephemeral","ttl":"1h"},"description":"A"}],"messages":[]}',
      "utf8"
    );
    const healed = healRequestPayload("anthropic", raw);
    expect(healed.body.toString("utf8")).toBe(
      '{"tools":[{"name":"a","description":"A"},{"name":"z","description":"Z","cache_control":{"type":"ephemeral","ttl":"1h"}}],"messages":[]}'
    );
  });
});

describe("H2: lossless healing", () => {
  it("keeps integers beyond 2^53, number spellings, unicode escapes, key order and whitespace byte-for-byte", () => {
    const zTool =
      '{ "name": "z_tool", "input_schema": {"type":"object", "properties": {"id": {"enum": [9007199254740993, 1.0, 1e2, -0.0]}, "label": {"type":"string", "default": "caf\\u00e9 \\ud83d\\ude00"}}} }';
    const aTool = '{"input_schema":{"properties":{"n":{"maximum":12345678901234567890}},"type":"object"},"name":"a_tool"}';
    const prefix = '{\n  "model": "claude-sonnet-4-5",\n  "temperature": 1.0,\n  "max_tokens": 4e3,\n  "tools": [\n    ';
    const sep = ",\n    ";
    const suffix =
      '\n  ],\n  "metadata": {"user_id": "u\\u002f1", "big": 9007199254740993},\n  "messages": [{"role": "user", "content": "h\\u00e9llo \\u2028 ✓"}]\n}\n';
    const raw = Buffer.from(`${prefix}${zTool}${sep}${aTool}${suffix}`, "utf8");

    const healed = healRequestPayload("anthropic", raw);

    expect(healed.changes).toHaveLength(1);
    expect(healed.body.toString("utf8")).toBe(`${prefix}${aTool}${sep}${zTool}${suffix}`);
    expect(healed.body.toString("utf8")).toContain("9007199254740993");
    expect(healed.body.toString("utf8")).not.toContain("9007199254740992");
  });

  it("forwards a schema-only request with nothing to reorder unchanged, including big integers", () => {
    const raw = Buffer.from('{"model":"claude-sonnet-4-5","tools":[{"name":"only","input_schema":{"enum":[9007199254740993]}}],"messages":[]}', "utf8");
    const healed = healRequestPayload("anthropic", raw);
    expect(healed.changes).toEqual([]);
    expect(healed.body.equals(raw)).toBe(true);
  });

  it("does not reserialize requests without tools (no whitespace normalization)", () => {
    const raw = Buffer.from('{ "model" : "claude-sonnet-4-5",  "messages": [ ], "n": 1.50 }', "utf8");
    const healed = healRequestPayload("anthropic", raw);
    expect(healed.changes).toEqual([]);
    expect(healed.body.equals(raw)).toBe(true);
  });

  it("sorts OpenAI function tools by function.name while preserving each tool's bytes", () => {
    const b = '{"type":"function","function":{"name":"b_fn","parameters":{"type":"object","properties":{"v":{"const":9007199254740993}}}}}';
    const a = '{"type":"function","function":{"parameters":{},"name":"a_fn"}}';
    const raw = Buffer.from(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"tools":[${b},${a}],"tool_choice":"auto"}`, "utf8");
    const healed = healRequestPayload("openai", raw);
    expect(healed.body.toString("utf8")).toBe(
      `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"tools":[${a},${b}],"tool_choice":"auto"}`
    );
  });

  it("leaves a request with duplicate root keys untouched", () => {
    const raw = Buffer.from('{"tools":[{"name":"z"},{"name":"a"}],"tools":[{"name":"z"},{"name":"a"}],"messages":[]}', "utf8");
    const healed = healRequestPayload("anthropic", raw);
    expect(healed.changes).toEqual([]);
    expect(healed.body.equals(raw)).toBe(true);
  });

  it("injects prompt_cache_key by appending bytes and keeps the rest of the body unchanged", () => {
    const raw = Buffer.from('{"model":"gpt-5", "seed": 9007199254740993,\n "messages":[{"role":"user","content":"hi"}]\n}', "utf8");
    const healed = healRequestPayload("openai", raw, { sortTools: false, cacheKey: "kvdiff-s1" });
    expect(healed.body.toString("utf8")).toBe(
      '{"model":"gpt-5", "seed": 9007199254740993,\n "messages":[{"role":"user","content":"hi"}],"prompt_cache_key":"kvdiff-s1"\n}'
    );
    // A non-string caller value still counts as present: never create a duplicate key
    const withNull = Buffer.from('{"model":"gpt-5","prompt_cache_key":null,"messages":[]}', "utf8");
    const untouched = healRequestPayload("openai", withNull, { sortTools: false, cacheKey: "kvdiff-s1" });
    expect(untouched.changes).toEqual([]);
    expect(untouched.body.equals(withNull)).toBe(true);
  });
});
