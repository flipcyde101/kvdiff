import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/*
 * M8 / 6A05 (round 6): emphasis is no longer special. A clock value is pinned only when its
 * line, trimmed of spaces and tabs, is exactly `<label>: <value>` and nothing else, and the next
 * line starts something new without any markup in the way. Matching never backtracks over
 * padding, so a heavily padded near-miss costs time linear in its length.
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

const both = (f: (t: string) => string): [string, string] => [f("17:00"), f("18:00")];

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

describe("M8 (round 6): markup on the next line never makes it independent", () => {
  it("keeps the reviewer's examples as sent", () => {
    expectKept([
      both((t) => `Current time: ${t}\n__Or__ later requires supervisor approval.`),
      both((t) => `Current time: ${t}\n<em>or later</em> requires approval.`),
      both((t) => `Current time: ${t}\nOr_later requires approval.`),
      both((t) => `Current time: ${t}\n**Before** then, ask.`),
      both((t) => `Current time: ${t}\n# Or later`),
    ]);
  });
});

describe("M8 (round 6): only an exact `<label>: <value>` line is a clock line", () => {
  it("no longer pins emphasised, bulleted, quoted, punctuated or sentence-style lines", () => {
    expectKept([
      both((t) => `- **Current time:** ${t}\nBe brief.`),
      both((t) => `**Current time**: ${t}\n\nRules follow.`),
      both((t) => `> Current time: ${t}`),
      both((t) => `1. Current time: ${t}`),
      both((t) => `Current time: \`${t}\``),
      both((t) => `Current time: ${t}.`),
      both((t) => `Current time = ${t}`),
      both((t) => `Today is 2026-12-17 ${t}`),
      ["Today's date is 2026-12-17.", "Today's date is 2026-12-18."],
    ]);
  });

  // N23 (round 7): `Current time: X\nBe brief.` and `Current time: X\ncwd: /repo`, pinned in
  // round 6, are now kept as sent (tests/n23-heal-clock-neighbours.test.ts).
  it("pins exact clock lines, indented or not, at the end of a block", () => {
    expectPinned([
      both((t) => `Current time: ${t}`),
      both((t) => `  Current time: ${t}\t`),
      both((t) => `Current time: ${t}\n\nRules follow.`),
      both((t) => `<env>\nWorking directory: /repo\nCurrent time: ${t}\n</env>`),
      ["<env>\nToday's date: 2026-12-17\n</env>", "<env>\nToday's date: 2026-12-18\n</env>"],
      ["Current date and time: 2026-12-17T09:00:00Z", "Current date and time: 2026-12-17T09:05:00Z"],
    ]);
  });
});

describe("6A05 (round 6): padded near-misses are matched in linear time", () => {
  it("rejects long padded clock lines quickly", () => {
    const timed = (n: number) => {
      const line = (t: string) => `Current time: ${t}` + " ".repeat(n) + "x" + "\n" + `Current time:${" ".repeat(n)}${t}${" \t".repeat(n)}#`;
      const started = performance.now();
      const { res } = pin(line("17:00"), line("18:00"));
      expect(res.changes).toEqual([]);
      return performance.now() - started;
    };
    timed(1_000); // warm up
    expect(timed(200_000)).toBeLessThan(1_000);
  });
});
