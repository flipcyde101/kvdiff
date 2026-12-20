import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/*
 * M8 / C01 (round 5): timestamp pinning is a whole-line rule. A clock value is pinned only when
 * its line is a single clock statement and nothing else, and the next line gives positive
 * evidence of starting something new. No bounded window: nothing on the line is skipped.
 */

function pin(prev: string, curr: string, provider: "anthropic" | "openai" = "anthropic") {
  const wrap = (system: string) =>
    provider === "anthropic"
      ? JSON.stringify({ model: "claude-sonnet-4-5", system, messages: [{ role: "user", content: "hi" }] })
      : JSON.stringify({ model: "gpt-5", messages: [{ role: "system", content: system }, { role: "user", content: "hi" }] });
  const res = healRequestPayload(provider, Buffer.from(wrap(curr), "utf8"), { sortTools: false, healTimestamps: true, baselineBody: wrap(prev) });
  const parsed = JSON.parse(res.body.toString("utf8"));
  return { res, system: provider === "anthropic" ? parsed.system : parsed.messages[0].content };
}

function expectKept(pairs: Array<[string, string]>) {
  for (const [prev, curr] of pairs) {
    for (const provider of ["anthropic", "openai"] as const) {
      const { res, system } = pin(prev, curr, provider);
      expect(system, `${provider}: ${JSON.stringify(curr)}`).toBe(curr);
      expect(res.changes).toEqual([]);
    }
  }
}

function expectPinned(pairs: Array<[string, string]>) {
  for (const [prev, curr] of pairs) {
    const { res, system } = pin(prev, curr);
    expect(system, JSON.stringify(curr)).toBe(prev);
    expect(res.changes).toEqual(["pinned volatile system timestamp to baseline"]);
  }
}

const both = (f: (t: string) => string): [string, string] => [f("17:00"), f("18:00")];

describe("M8 (round 5): a Markdown-emphasised continuation keeps the value as sent", () => {
  it("leaves the reviewer's example and its variants alone", () => {
    expectKept([
      both((t) => `Current time: ${t}\n**or later** requires supervisor approval.`),
      both((t) => `Current time: ${t}\n*or later* requires supervisor approval.`),
      both((t) => `Current time: ${t}\n_or later_ requires supervisor approval.`),
      both((t) => `Current time: ${t}\n**Or later**, escalate.`),
      both((t) => `Current time: ${t}\n> or later requires approval`),
      both((t) => `- Current time: ${t}\n  - or later requires approval`),
      both((t) => `Current time: ${t}\n(or later) requires approval`),
      both((t) => `Current time: ${t}\n\`or later\` requires approval`),
      both((t) => `Current time: ${t}\nto 19:00 is quiet hours`),
    ]);
  });
});

describe("C01 (round 5): nothing on a clock line is truncated or skipped", () => {
  it("leaves the reviewer's long-padding example alone", () => {
    const instruction = (time: string) => `Current time: ${time}.` + " ".repeat(158) + "Or later, escalate.";
    expectKept([[instruction("17:00"), instruction("18:00")]]);
  });

  it("never pins a value that shares its line with anything else", () => {
    expectKept([
      both((t) => `Current time: ${t}.${" ".repeat(500)}Or later, escalate.`),
      both((t) => `Be terse. Current time: ${t}. Cite files.`),
      both((t) => `Current date: 2026-12-17; Current time: ${t}`),
      both((t) => `| Current time: ${t} | Model: x |`),
      both((t) => `Current time: ${t} UTC, later is fine`),
      both((t) => `Rules. Current time: ${t}`),
    ]);
  });
});

describe("Round 5: whole clock lines still pin", () => {
  // Round 6 (M8): bulleted, quoted, emphasised and sentence-style lines are no longer clock lines
  // (see r6-heal-clock.test.ts); exact `<label>: <value>` lines still pin.
  it("pins exact clock lines", () => {
    expectPinned([
      both((t) => `Current time: ${t}`),
      both((t) => `Current time: ${t}\n\nRules follow.`),
      both((t) => `<env>\nWorking directory: /repo\nCurrent time: ${t}\n</env>`),
      ["Today's date: 2026-12-17\n\nÉcris en français.", "Today's date: 2026-12-18\n\nÉcris en français."],
    ]);
  });

  // N23 (round 7): a field or a capitalised word directly after the clock line is no evidence.
  it("no longer pins before a field or a new sentence on the next line", () => {
    expectKept([
      both((t) => `Current time: ${t}\ncwd: /repo`),
      ["Today's date: 2026-12-17\nÉcris en français.", "Today's date: 2026-12-18\nÉcris en français."],
    ]);
  });

  it("matches clock lines in time linear in the text, and a long line of fields is left alone", () => {
    const n = 60_000;
    const lines = (last: string, sep: string) => [...Array.from({ length: n - 1 }, () => "Current time: 09:00"), `Current time: ${last}`].join(sep);
    const started = Date.now();
    const multi = pin(lines("09:00", "\n"), lines("09:05", "\n"));
    const single = pin(lines("09:00", "; "), lines("09:05", "; "));
    const elapsed = Date.now() - started;
    expect(multi.res.changes).toEqual(["pinned volatile system timestamp to baseline"]);
    expect(multi.system.endsWith("Current time: 09:00")).toBe(true);
    expect(single.res.changes).toEqual([]);
    expect(elapsed).toBeLessThan(3000);
  });
});
