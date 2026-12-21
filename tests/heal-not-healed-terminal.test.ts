import { describe, expect, it } from "vitest";
import { formatExitSummary, formatTurnLine } from "../src/launcher/hud.js";
import { confirmed, turn } from "./helpers/field-fixtures.js";

/*
 * A request `--heal` was asked to change and could not read is forwarded as sent, and the turn
 * records why. The terminal said nothing about it: the banner read "HEAL ON", the run ended with
 * the usual summary, and only the inspector of a single turn showed that nothing had been healed.
 * Claude Code 2.1.332 sends a system message inside `messages` on every request, a form the heal
 * tables do not hold, so a whole run under `--heal` could change no request and say so nowhere.
 */

const ROLE = "messages[1].role has an unsupported value";
const UTF8 = "body is not valid UTF-8";
const skipped = (reason: string) => ({ healed: false, healChanges: [`heal skipped: ${reason}`] });
const changed = { healed: true, healChanges: ["reordered 15 tool definitions by name"] };
const hit = { kind: "NONE", byteOffset: null, jsonPath: null, wastedUsd: 0, wastedTokens: 0 } as const;

const healLine = (text: string): string | undefined => text.split("\n").find((l) => l.startsWith("[kvdiff] Heal:"));

describe("the exit summary says what healing did", () => {
  it("names the reason when no request was changed", () => {
    const turns = [1, 2, 3, 4, 5].map((i) => turn(i, hit, skipped(ROLE)));
    expect(healLine(formatExitSummary(turns, "ui"))).toBe(
      `[kvdiff] Heal: 0 of 5 requests changed; 5 forwarded as sent, not healed (${ROLE})`
    );
  });

  it("counts changed and unchanged requests apart, most common reason first", () => {
    const turns = [
      turn(1, hit, changed),
      turn(2, hit, skipped(UTF8)),
      turn(3, hit, skipped(ROLE)),
      turn(4, hit, skipped(ROLE)),
      turn(5, hit),
      turn(6, hit, skipped("this route has no supported healing")),
    ];
    expect(healLine(formatExitSummary(turns, "ui"))).toBe(
      `[kvdiff] Heal: 1 of 6 requests changed; 4 forwarded as sent, not healed (2: ${ROLE}; 2: other reasons)`
    );
  });

  it("says how many requests were changed when none was left out", () => {
    expect(healLine(formatExitSummary([turn(1, hit, changed), turn(2, hit)], "ui"))).toBe("[kvdiff] Heal: 1 of 2 requests changed");
    expect(healLine(formatExitSummary([turn(1, hit, changed)], "ui"))).toBe("[kvdiff] Heal: 1 of 1 request changed");
  });

  it("stays silent when healing did nothing and left nothing out", () => {
    expect(healLine(formatExitSummary([turn(1, hit), turn(2, hit)], "ui"))).toBeUndefined();
    expect(healLine(formatExitSummary([], "ui"))).toBeUndefined();
  });

  it("is printed before the worst break and the link to the UI", () => {
    const lines = formatExitSummary([turn(1, hit), turn(2, {}, skipped(ROLE))], "ui").split("\n");
    const at = (start: string) => lines.findIndex((l) => l.startsWith(start));
    expect(at("[kvdiff] Heal:")).toBeGreaterThan(at("[kvdiff] Session complete"));
    expect(at("[kvdiff] Heal:")).toBeLessThan(at("[kvdiff] Worst break"));
    expect(at("[kvdiff] Worst break")).toBeLessThan(at("[kvdiff] Inspect waterfall"));
  });
});

describe("a turn's line says when its request was not healed", () => {
  const part = `not healed (${ROLE})`;

  it("on a hit, a break, a compaction and an unfinished generation", () => {
    expect(formatTurnLine(turn(2, hit, skipped(ROLE))).split(" | ")).toContain(part);
    const broke = formatTurnLine(turn(3, {}, skipped(ROLE)));
    expect(broke).toContain(` | ${part} ⚠ HISTORY_MUTATED at $.messages[3].content`);
    const compacted = formatTurnLine(turn(4, { kind: "COMPACTED", compaction: confirmed }, skipped(ROLE)));
    expect(compacted.endsWith(` | ${part}`)).toBe(true);
    const unfinished = formatTurnLine(turn(5, hit, { ...skipped(ROLE), generationStatus: "unterminated" }));
    expect(unfinished.endsWith(` | ${part}`)).toBe(true);
  });

  it("and nothing otherwise", () => {
    expect(formatTurnLine(turn(2, hit))).not.toContain("not healed");
    expect(formatTurnLine(turn(2, hit, changed))).not.toContain("not healed");
  });
});
