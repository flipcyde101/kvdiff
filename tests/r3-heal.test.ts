import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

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
      ["Current time: 17:00 UTC\nBe brief.", "Current time: 18:00 UTC\nBe brief."],
      ["Current date: 2026-12-17.", "Current date: 2026-12-18."],
      ["Be terse. Current time: 2026-12-17T09:00:00Z. Cite files.", "Be terse. Current time: 2026-12-17T09:05:00Z. Cite files."],
      ["Current date: 2026-12-17; Current time: 09:00", "Current date: 2026-12-18; Current time: 09:05"],
      ["| Current time: 09:00 | Model: x |", "| Current time: 09:05 | Model: x |"],
    ];
    for (const [prev, curr] of cases) {
      const { res, system } = pin(prev, curr);
      expect(system, curr).toBe(prev);
      expect(res.changes).toEqual(["pinned volatile system timestamp to baseline"]);
    }
  });
});
