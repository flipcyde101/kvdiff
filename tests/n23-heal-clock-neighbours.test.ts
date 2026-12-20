import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/*
 * N23 / Astra M8 (round 7): a clock line is pinned only when the lines around it show that it is a
 * field of an environment block and not half of a wrapped rule. No guess is made from how a
 * neighbouring line of prose begins or ends:
 *   - after it:  nothing, a blank line, an environment tag line (`</env>`) or another clock line;
 *   - before it: nothing, a blank line, an environment tag line, a field line (`OS Version: x`)
 *     or a finished sentence (it ends in `.`, `!` or `?`).
 * Anything else keeps the value as sent.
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
      expect(res.changes, `${provider}: ${JSON.stringify(curr)}`).toEqual([]);
    }
  }
}

function expectPinned(pairs: Array<[string, string]>) {
  for (const [prev, curr] of pairs) {
    for (const provider of ["anthropic", "openai"] as const) {
      const { res, system } = pin(prev, curr, provider);
      expect(system, `${provider}: ${JSON.stringify(curr)}`).toBe(prev);
      expect(res.changes).toEqual(["pinned volatile system timestamp to baseline"]);
    }
  }
}

describe("N23: the line before a clock line", () => {
  it("keeps the reviewer's wrapped clause as sent", () => {
    expectKept([both((t) => `Escalate only when the header reads\nCurrent time: ${t}\n\nBe concise.`)]);
  });

  it("keeps the value after an unfinished line of prose, a label without a value or a non-environment tag", () => {
    expectKept([
      both((t) => `Be concise\nCurrent time: ${t}`),
      both((t) => `Escalate when the header reads (exactly)\nCurrent time: ${t}`),
      both((t) => `If the header is:\nCurrent time: ${t}`),
      both((t) => `The header to match:\nCurrent time: ${t}\n`),
      both((t) => `Escalate at 17:30 unless the header reads\nCurrent time: ${t}`),
      both((t) => `See https://example.com/rules when the header reads\nCurrent time: ${t}`),
      both((t) => `- Platform: linux\nCurrent time: ${t}`),
      both((t) => `<em>\nCurrent time: ${t}\n</em>`),
      both((t) => `<when>\nCurrent time: ${t}\n</when>\n<then>\nescalate\n</then>`),
      both((t) => `</rule>\nCurrent time: ${t}`),
    ]);
  });

  it("pins after nothing, a blank line, an environment tag line, a field line or a finished sentence", () => {
    expectPinned([
      both((t) => `Current time: ${t}`),
      both((t) => `Be concise.\nCurrent time: ${t}`),
      both((t) => `Ready?\nCurrent time: ${t}`),
      both((t) => `You are a coding agent.\n\nCurrent time: ${t}`),
      both((t) => `<env>\nCurrent time: ${t}\n</env>`),
      both((t) => `<environment_context>\nCurrent time: ${t}\n</environment_context>`),
      both((t) => `OS Version: Linux 5.15.0-139-generic\nCurrent time: ${t}`),
      both((t) => `Is directory a git repo: Yes\nCurrent time: ${t}\n</env>`),
      both((t) => `Knowledge cutoff: 2024-06\nCurrent time: ${t}\n\nImage input capabilities: Enabled`),
      ["Today's date: 2026-12-17\nCurrent time: 23:59", "Today's date: 2026-12-18\nCurrent time: 00:04"],
    ]);
  });
});

describe("N23: the line after a clock line", () => {
  it("keeps the reviewer's capitalised continuations as sent", () => {
    expectKept([
      both((t) => `Current time: ${t}\nEST or later requires approval.`),
      both((t) => `Current time: ${t}\nPM is the cutoff.`),
      both((t) => `Current time: ${t}\nUTC+2 is when maintenance starts.`),
      both((t) => `Current time: ${t}\nIs the daily cutoff.`),
    ]);
  });

  it("no longer guesses from a capitalised word or a field-shaped line", () => {
    expectKept([
      both((t) => `Current time: ${t}\nMarks the end of the shift.`),
      both((t) => `Current time: ${t}\nBe brief.`),
      both((t) => `Current time: ${t}\nEST: escalate.`),
      both((t) => `Current time: ${t}\nSharp: begin the handover.`),
      both((t) => `Current time: ${t}\ncwd: /repo`),
      // another clock line ends the block only when it is itself followed by a boundary
      both((t) => `Current time: ${t}\nToday's date: 2026-12-17\nor later requires approval.`),
    ]);
  });

  it("pins before nothing, a blank line, an environment tag line or another clock line", () => {
    expectPinned([
      both((t) => `Current time: ${t}\n`),
      both((t) => `Current time: ${t}\n\nBe brief.`),
      both((t) => `Current time: ${t}\n  \t\nBe brief.`),
      both((t) => `<env>\nPlatform: linux\nCurrent time: ${t}\n</env>\nYou are powered by a model.`),
      both((t) => `Current time: ${t}\nToday's date: 2026-12-17\n`),
    ]);
  });
});

describe("Astra M8: a tag line is a boundary only when it names an environment block", () => {
  it("keeps the reviewer's standalone inline tag example as sent", () => {
    expectKept([both((t) => `Current time: ${t}\n<em>\nor later requires supervisor approval.\n</em>`)]);
  });

  it("keeps the value beside any other tag line", () => {
    expectKept([
      both((t) => `Current time: ${t}\n<strong>\nor later requires approval.\n</strong>`),
      both((t) => `Current time: ${t}\n<p>\nor later requires approval.\n</p>`),
      both((t) => `Current time: ${t}\n</em>\nor later requires approval.`),
      both((t) => `Current time: ${t}\n<rules>\nEscalate.\n</rules>`),
      both((t) => `Current time: ${t}\n</condition>`),
    ]);
  });

  it("accepts the environment block names, in either case and with - or _", () => {
    expectPinned([
      both((t) => `<ENV>\nCurrent time: ${t}\n</ENV>`),
      both((t) => `<context>\nCurrent time: ${t}\n</context>`),
      both((t) => `<environment-details>\nCurrent time: ${t}\n</environment-details>`),
      both((t) => `<system_info>\nCurrent time: ${t}\n</system_info>`),
    ]);
  });
});
