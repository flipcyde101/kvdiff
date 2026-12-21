import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

function pin(prev: string, curr: string, provider: "anthropic" | "openai" = "anthropic") {
  const wrap = (system: string) =>
    provider === "anthropic"
      ? JSON.stringify({ model: "claude-sonnet-4-5", system, messages: [{ role: "user", content: "hi" }] })
      : JSON.stringify({ model: "gpt-5", messages: [{ role: "system", content: system }, { role: "user", content: "hi" }] });
  const res = healRequestPayload(provider, Buffer.from(wrap(curr), "utf8"), { sortTools: false, healTimestamps: true, baselineBody: wrap(prev) });
  const parsed = JSON.parse(res.body.toString("utf8"));
  return { res, system: provider === "anthropic" ? parsed.system : parsed.messages[0].content };
}

describe("M8 (round 4): a wrapped conditional instruction is never reversed", () => {
  it("leaves a clock value whose sentence continues on the next line alone", () => {
    const rules: Array<[string, string]> = [
      ["Current time: 17:00\nor later requires supervisor approval.", "Current time: 18:00\nor later requires supervisor approval."],
      ["Current time: 17:00\r\nor later requires supervisor approval.", "Current time: 18:00\r\nor later requires supervisor approval."],
      ["Current date: 2026-12-31\n  and after needs sign-off", "Current date: 2027-01-31\n  and after needs sign-off"],
      ["- Current time: 17:00\n  onwards is out of hours", "- Current time: 18:00\n  onwards is out of hours"],
      ["Current time: 17:00\nOr later, escalate.", "Current time: 18:00\nOr later, escalate."],
      ["Current time: 17:00.\nor later requires approval", "Current time: 18:00.\nor later requires approval"],
      ["Rules. Current time: 17:00\nrequires approval after this", "Rules. Current time: 18:00\nrequires approval after this"],
      ["Today is 2026-12-24\nor later, refuse.", "Today is 2026-12-25\nor later, refuse."],
      ["Current time: 17:00\nrequires approval: ask a supervisor", "Current time: 18:00\nrequires approval: ask a supervisor"],
    ];
    for (const [prev, curr] of rules) {
      for (const provider of ["anthropic", "openai"] as const) {
        const { res, system } = pin(prev, curr, provider);
        expect(system, `${provider}: ${JSON.stringify(curr)}`).toBe(curr);
        expect(res.changes).toEqual([]);
      }
    }
  });

  it("still pins clock lines followed by an environment tag, a blank line or the end of the text", () => {
    const cases: Array<[string, string]> = [
      ["<env>\n  Current date: 2026-12-17\n</env>", "<env>\n  Current date: 2026-12-18\n</env>"],
      ["Current time: 17:00\n\nor later sections follow.", "Current time: 18:00\n\nor later sections follow."],
      ["You are helpful.\nCurrent date: 2026-12-17\n\nBe brief.", "You are helpful.\nCurrent date: 2026-12-18\n\nBe brief."],
      ["Current time: 17:00", "Current time: 18:00"],
    ];
    for (const [prev, curr] of cases) {
      const { res, system } = pin(prev, curr);
      expect(system, JSON.stringify(curr)).toBe(prev);
      expect(res.changes).toEqual(["pinned volatile system timestamp to baseline"]);
    }
  });

  // N23 (round 7): a capitalised word or a field after the clock line proves nothing (`Is the
  // daily cutoff.`, `EST: escalate`), so these four, pinned until round 6, are kept as sent.
  it("no longer pins a clock line followed directly by a new sentence or a field", () => {
    const cases: Array<[string, string]> = [
      ["Current time: 17:00 UTC\nBe brief.", "Current time: 18:00 UTC\nBe brief."],
      ["Current date: 2026-12-17\nWorking directory: /repo", "Current date: 2026-12-18\nWorking directory: /repo"],
      ["Current date: 2026-12-17\ncwd: /repo", "Current date: 2026-12-18\ncwd: /repo"],
      ["You are helpful.\nCurrent date: 2026-12-17\nBe brief.", "You are helpful.\nCurrent date: 2026-12-18\nBe brief."],
    ];
    for (const [prev, curr] of cases) {
      const { res, system } = pin(prev, curr);
      expect(system, JSON.stringify(curr)).toBe(curr);
      expect(res.changes).toEqual([]);
    }
  });
});

describe("B02: clock-line matching is linear in a long prompt", () => {
  it("many clock lines are matched without rescanning the rest of the text", () => {
    const n = 60_000;
    const line = (last: string) => [...Array.from({ length: n - 1 }, () => "Current time: 09:00"), `Current time: ${last}`].join("\n");
    const started = Date.now();
    const { res, system } = pin(line("09:00"), line("09:05"));
    const elapsed = Date.now() - started;
    expect(res.changes).toEqual(["pinned volatile system timestamp to baseline"]);
    expect(system.endsWith("Current time: 09:00")).toBe(true);
    expect(elapsed).toBeLessThan(1500);
  });
});
