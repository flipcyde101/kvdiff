import { describe, expect, it } from "vitest";
import { healRequestPayload, type HealOperation } from "../src/heal/canonicalize.js";

function pin(prev: string, curr: string, provider: "anthropic" | "openai" = "anthropic") {
  const wrap = (system: string) =>
    provider === "anthropic"
      ? JSON.stringify({ model: "claude-sonnet-4-5", system, messages: [{ role: "user", content: "hi" }] })
      : JSON.stringify({ model: "gpt-5", messages: [{ role: "system", content: system }, { role: "user", content: "hi" }] });
  const res = healRequestPayload(provider, Buffer.from(wrap(curr), "utf8"), {
    sortTools: false,
    healTimestamps: true,
    baselineBody: wrap(prev),
  });
  const parsed = JSON.parse(res.body.toString("utf8"));
  return { res, system: provider === "anthropic" ? parsed.system : parsed.messages[0].content };
}

describe("M8: a clock field never consumes a rule that follows its value", () => {
  it("leaves a standalone-looking label followed by conditional prose alone", () => {
    const rules: Array<[string, string]> = [
      ["Current time: 17:00 or later requires supervisor approval.", "Current time: 18:00 or later requires supervisor approval."],
      ["Current date: 2026-12-31 and after needs sign-off", "Current date: 2027-01-31 and after needs sign-off"],
      ["- Current time: 17:00 onwards is out of hours", "- Current time: 18:00 onwards is out of hours"],
      ["Current time: 17:00, or later, escalate.", "Current time: 18:00, or later, escalate."],
      ["Current time: 17:00. Or later, escalate.", "Current time: 18:00. Or later, escalate."],
      ["Current time: 17:00; later requires approval", "Current time: 18:00; later requires approval"],
      ["Rules. Current time: 17:00 or later requires approval", "Rules. Current time: 18:00 or later requires approval"],
      // Round 5 (M8 / C01): a value that shares its line with anything else is never pinned
      ["Be terse. Current time: 2026-12-17T09:00:00Z. Cite files.", "Be terse. Current time: 2026-12-17T09:05:00Z. Cite files."],
      ["Current date: 2026-12-17; Current time: 09:00", "Current date: 2026-12-18; Current time: 09:05"],
      ["| Current time: 09:00 | Model: x |", "| Current time: 09:05 | Model: x |"],
    ];
    for (const [prev, curr] of rules) {
      for (const provider of ["anthropic", "openai"] as const) {
        const { res, system } = pin(prev, curr, provider);
        expect(system, `${provider}: ${curr}`).toBe(curr);
        expect(res.changes).toEqual([]);
      }
    }
  });

  it("still pins a field whose whole value is the clock", () => {
    const cases: Array<[string, string]> = [
      ["Current time: 17:00", "Current time: 18:00"],
      // N23 (round 7): a blank line ends the block; prose directly after the clock line does not.
      ["Current time: 17:00 UTC\n\nBe brief.", "Current time: 18:00 UTC\n\nBe brief."],
      ["Current date: 2026-12-17", "Current date: 2026-12-18"],
      ["Be terse.\nCurrent time: 2026-12-17T09:00:00Z\n\nCite files.", "Be terse.\nCurrent time: 2026-12-17T09:05:00Z\n\nCite files."],
      ["Current date: 2026-12-17\nCurrent time: 09:00", "Current date: 2026-12-18\nCurrent time: 09:05"],
    ];
    for (const [prev, curr] of cases) {
      const { res, system } = pin(prev, curr);
      expect(system, curr).toBe(prev);
      expect(res.changes).toEqual(["pinned volatile system timestamp to baseline"]);
    }
  });
});

describe("H8: healing selects fields and validates elements per operation", () => {
  const heal = (body: string, operation: HealOperation, extra: Record<string, unknown> = {}) =>
    healRequestPayload("openai", Buffer.from(body, "utf8"), { operation, ...extra });

  it("a chat request never has its gateway-specific `instructions` extension rewritten", () => {
    const base = JSON.stringify({ model: "m", instructions: "Current time: 09:00", messages: [{ role: "user", content: "hi" }] });
    const curr = JSON.stringify({ model: "m", instructions: "Current time: 09:05", messages: [{ role: "user", content: "hi" }] });
    const res = heal(curr, "openai.chat", { sortTools: false, healTimestamps: true, baselineBody: base });
    expect(res.body.toString("utf8")).toBe(curr);
    expect(res.changes).toEqual([]);
  });

  it("a Responses request with a `messages` extension is forwarded as sent", () => {
    // Round 8 (H8): `messages` is not a Responses member, so the request is not understood and
    // neither the extension nor the instructions are rewritten.
    const mk = (a: string, b: string) =>
      JSON.stringify({ model: "m", instructions: `Current time: ${a}`, input: "hi", messages: [{ role: "system", content: `Current time: ${b}` }] });
    const res = heal(mk("09:05", "10:05"), "openai.responses", { sortTools: false, healTimestamps: true, baselineBody: mk("09:00", "10:00") });
    expect(res.body.toString("utf8")).toBe(mk("09:05", "10:05"));
    expect(res.skipped).toBe("body has an unsupported member");
  });

  it("unsupported message elements leave the whole request byte-for-byte", () => {
    const tools = '"tools":[{"type":"function","function":{"name":"z"}},{"type":"function","function":{"name":"a"}}]';
    const cases: Array<[HealOperation, string]> = [
      ["openai.chat", `{"model":"m","messages":["hi",{"role":"user","content":"x"}],${tools}}`],
      ["openai.chat", `{"model":"m","messages":[{"content":"no role"}],${tools}}`],
      ["openai.chat", `{"model":"m","messages":[{"role":7,"content":"x"}],${tools}}`],
      ["openai.responses", `{"model":"m","input":[1,2],${tools}}`],
    ];
    for (const [op, body] of cases) {
      const res = heal(body, op, { cacheKey: "k" });
      expect(res.body.toString("utf8"), body).toBe(body);
      expect(res.changes).toEqual([]);
    }
    const anthropic = '{"model":"c","messages":[null],"tools":[{"name":"z"},{"name":"a"}]}';
    expect(healRequestPayload("anthropic", Buffer.from(anthropic)).body.toString("utf8")).toBe(anthropic);
    const gemini = '{"contents":["x"],"tools":[{"functionDeclarations":[{"name":"z"},{"name":"a"}]}]}';
    expect(healRequestPayload("gemini", Buffer.from(gemini)).body.toString("utf8")).toBe(gemini);
  });

  it("tools without a name (built-in tools) are never reordered", () => {
    const body = '{"model":"m","input":"hi","tools":[{"type":"web_search"},{"type":"function","name":"a"}]}';
    const res = heal(body, "openai.responses");
    expect(res.body.toString("utf8")).toBe(body);
    const decls = '{"contents":[{"role":"user","parts":[{"text":"x"}]}],"tools":[{"functionDeclarations":[{"name":"z"},{"description":"no name"}]}]}';
    expect(healRequestPayload("gemini", Buffer.from(decls)).body.toString("utf8")).toBe(decls);
  });

  it("valid requests still heal", () => {
    const body = '{"model":"m","messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":"z"}},{"type":"function","function":{"name":"a"}}]}';
    expect(heal(body, "openai.chat").changes).toEqual(["reordered 2 tool definitions by name"]);
    const resp = '{"model":"m","input":[{"role":"user","content":"hi"},{"type":"function_call_output","call_id":"c","output":"x"}],"tools":[{"type":"function","name":"z"},{"type":"function","name":"a"}]}';
    expect(heal(resp, "openai.responses").changes).toEqual(["reordered 2 tool definitions by name"]);
  });
});
