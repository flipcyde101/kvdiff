import { describe, it, expect } from "vitest";
import { jsonSpanReadCounts, resetJsonSpanReadCounts } from "../src/heal/json-spans.js";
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

describe("M8: timestamp pinning only touches recognized clock fields", () => {
  function pinSystem(prevSystem: string, currSystem: string, provider: "anthropic" | "openai" = "anthropic") {
    const wrap = (system: string) =>
      provider === "anthropic"
        ? JSON.stringify({ model: "claude-sonnet-4-5", system, messages: [{ role: "user", content: "hi" }] })
        : JSON.stringify({ model: "gpt-5", messages: [{ role: "system", content: system }, { role: "user", content: "hi" }] });
    const curr = Buffer.from(wrap(currSystem), "utf8");
    const res = healRequestPayload(provider, curr, { sortTools: false, healTimestamps: true, baselineBody: wrap(prevSystem) });
    const parsed = JSON.parse(res.body.toString("utf8"));
    const system = provider === "anthropic" ? parsed.system : parsed.messages[0].content;
    return { res, system, curr };
  }

  it("does not revert a changed deadline in normal prompt text", () => {
    const { res, system, curr } = pinSystem(
      "Ship the release by 2026-12-17T10:00:00Z.",
      "Ship the release by 2026-12-18T10:00:00Z."
    );
    expect(system).toBe("Ship the release by 2026-12-18T10:00:00Z.");
    expect(res.changes).toEqual([]);
    expect(res.body.equals(curr)).toBe(true);
  });

  it("does not pin a clock field when a deadline elsewhere in the text also changed", () => {
    const { system } = pinSystem(
      "Deadline: 2026-12-17T10:00:00Z. Current time: 2026-12-17T09:00:00Z",
      "Deadline: 2026-12-18T10:00:00Z. Current time: 2026-12-17T09:05:00Z"
    );
    expect(system).toBe("Deadline: 2026-12-18T10:00:00Z. Current time: 2026-12-17T09:05:00Z");
  });

  it("a literal <TS> in user text cannot collide with a timestamp", () => {
    const { system } = pinSystem(
      "Reply with the literal <TS> token. Current time: 2026-12-17T09:00:00Z",
      "Reply with the literal 2026-12-18T10:00:00Z token. Current time: 2026-12-17T09:05:00Z"
    );
    expect(system).toBe("Reply with the literal 2026-12-18T10:00:00Z token. Current time: 2026-12-17T09:05:00Z");

    const kept = pinSystem("Use <TS> as the marker.\nCurrent time: 09:00:00", "Use <TS> as the marker.\nCurrent time: 09:05:00");
    expect(kept.system).toBe("Use <TS> as the marker.\nCurrent time: 09:00:00");
  });

  it("does not pin unlabeled clock times", () => {
    const { system } = pinSystem("Nightly build ran at 03:00:00 UTC.", "Nightly build ran at 04:00:00 UTC.");
    expect(system).toBe("Nightly build ran at 04:00:00 UTC.");
  });

  it("pins recognized clock fields: Current time, Today's date, Current date and time", () => {
    // Round 6 (M8): only `<label>: <value>` lines; the sentence form `Today's date is ...` is kept as sent.
    expect(pinSystem("Be brief.\nToday's date: 2026-12-17", "Be brief.\nToday's date: 2026-12-18").system).toBe(
      "Be brief.\nToday's date: 2026-12-17"
    );
    expect(
      pinSystem(
        "Current date and time: 2026-12-17 10:00:00 UTC\n\nYou are helpful.",
        "Current date and time: 2026-12-17 10:07:12 UTC\n\nYou are helpful.",
        "openai"
      ).system
    ).toBe("Current date and time: 2026-12-17 10:00:00 UTC\n\nYou are helpful.");
  });

  it("replaces only the timestamp span, keeping the current request's own escape spellings", () => {
    const base = '{"model":"claude-sonnet-4-5","system":"Caf\\u00e9 bot.\\nCurrent time: 09:00:00","messages":[]}';
    const curr = Buffer.from('{"model":"claude-sonnet-4-5","system":"Café bot.\\nCurrent time: 09:05:00","messages":[{"role":"user","content":"x"}]}', "utf8");
    const res = healRequestPayload("anthropic", curr, { sortTools: false, healTimestamps: true, baselineBody: base });
    expect(res.body.toString("utf8")).toBe(
      '{"model":"claude-sonnet-4-5","system":"Café bot.\\nCurrent time: 09:00:00","messages":[{"role":"user","content":"x"}]}'
    );
    // an escaped multi-byte prefix and a surrogate pair before the field shift nothing
    const base2 = '{"system":"\\ud83d\\ude00 \\"q\\".\\nCurrent date: 2026-12-17","messages":[]}';
    const curr2 = Buffer.from('{"system":"😀 \\"q\\".\\nCurrent date: 2026-12-18","messages":[]}', "utf8");
    const res2 = healRequestPayload("anthropic", curr2, { sortTools: false, healTimestamps: true, baselineBody: base2 });
    expect(res2.body.toString("utf8")).toBe('{"system":"😀 \\"q\\".\\nCurrent date: 2026-12-17","messages":[]}');
  });

  it("never pins conditional business rules or prose that mention a date or time", () => {
    const rules: Array<[string, string]> = [
      ["Process invoices only when the date is 2026-12-31.", "Process invoices only when the date is 2027-01-31."],
      ["If the current time is 17:00, stop.", "If the current time is 18:00, stop."],
      ["Escalate when the current date is 2026-12-31 or later.", "Escalate when the current date is 2027-01-31 or later."],
      ["Refuse unless today is 2026-12-24.", "Refuse unless today is 2026-12-25."],
      ["Escalate when Current time: 17:00 passes.", "Escalate when Current time: 18:00 passes."],
      ["Rules:\nOnly act when the time is 09:00:00", "Rules:\nOnly act when the time is 10:00:00"],
    ];
    for (const [prev, curr] of rules) {
      for (const provider of ["anthropic", "openai"] as const) {
        const { res, system } = pinSystem(prev, curr, provider);
        expect(system, `${provider}: ${curr}`).toBe(curr);
        expect(res.changes).toEqual([]);
      }
    }
  });

  it("pins standalone clock lines and dedicated fields only", () => {
    expect(pinSystem("You are helpful.\nCurrent date: 2026-12-17\n\nBe brief.", "You are helpful.\nCurrent date: 2026-12-18\n\nBe brief.").system).toBe(
      "You are helpful.\nCurrent date: 2026-12-17\n\nBe brief."
    );
    // N23 (round 7): without the blank line, `Be brief.` could be the rest of the clock line's sentence.
    expect(pinSystem("You are helpful.\nCurrent date: 2026-12-17\nBe brief.", "You are helpful.\nCurrent date: 2026-12-18\nBe brief.").system).toBe(
      "You are helpful.\nCurrent date: 2026-12-18\nBe brief."
    );
    expect(pinSystem("<env>\n  Current date: 2026-12-17\n</env>", "<env>\n  Current date: 2026-12-18\n</env>").system).toBe(
      "<env>\n  Current date: 2026-12-17\n</env>"
    );
    // Round 5 (M8 / C01): a field that shares its line with other text is left as sent
    expect(pinSystem("Be terse. Current time: 2026-12-17T09:00:00Z. Cite files.", "Be terse. Current time: 2026-12-17T09:05:00Z. Cite files.").system).toBe(
      "Be terse. Current time: 2026-12-17T09:05:00Z. Cite files."
    );
  });
});

describe("N4: timestamp matching walks the request once", () => {
  it("reads each system array and part a bounded number of times, independent of its length", () => {
    const parts = (n: number, clock: string) =>
      Array.from({ length: n }, (_, i) => ({ text: i === n - 1 ? `Current time: ${clock}` : `rule ${i}` }));
    const counts: Record<number, { arrays: number; objects: number }> = {};
    for (const n of [50, 800]) {
      const body = (clock: string) => JSON.stringify({ systemInstruction: { parts: parts(n, clock) }, contents: [] });
      resetJsonSpanReadCounts();
      const res = healRequestPayload("gemini", Buffer.from(body("09:05:00")), {
        sortTools: false,
        healTimestamps: true,
        baselineBody: body("09:00:00"),
      });
      expect(res.changes).toEqual(["pinned volatile system timestamp to baseline"]);
      counts[n] = { arrays: jsonSpanReadCounts.arrays, objects: jsonSpanReadCounts.objects };
    }
    // arrays: a constant number of reads; objects: linear in the parts, never quadratic
    // (one validation pass over the system parts, H8, then the two walks)
    expect(counts[800].arrays).toBe(counts[50].arrays);
    expect(counts[800].objects).toBeLessThanOrEqual(3 * 800 + 20);
  });

  it("walks leading OpenAI system messages once", () => {
    const msgs = (n: number, clock: string) => [
      ...Array.from({ length: n }, (_, i) => ({ role: "system", content: i === 0 ? `Current time: ${clock}` : `rule ${i}` })),
      { role: "user", content: "hi" },
    ];
    resetJsonSpanReadCounts();
    const body = (clock: string) => JSON.stringify({ model: "gpt-5", messages: msgs(600, clock) });
    const res = healRequestPayload("openai", Buffer.from(body("09:05:00")), {
      sortTools: false,
      healTimestamps: true,
      baselineBody: body("09:00:00"),
    });
    expect(res.changes).toEqual(["pinned volatile system timestamp to baseline"]);
    // One validation pass over the messages (H8), then the two walks: still linear in the length.
    expect(jsonSpanReadCounts.arrays).toBeLessThanOrEqual(5);
    expect(jsonSpanReadCounts.objects).toBeLessThanOrEqual(3 * 601 + 20);
  });
});
