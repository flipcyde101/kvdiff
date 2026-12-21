import { describe, expect, it } from "vitest";
import { formatNotBreakLines, type SessionReportPayload } from "../src/cli.js";
import { formatTurnLine } from "../src/launcher/hud.js";
import { ceilFixed, formatUsdUpperBound } from "../src/report/measure-labels.js";
import { compactionFigures, costLabel } from "../ui/src/labels.js";
import type { CompactionFacts } from "../src/types.js";
import { confirmed, turn } from "./helpers/field-fixtures.js";

/*
 * Astra 8A06: a figure shown after "at most" promises a maximum, so it is rounded up at the shown
 * precision. Nearest rounding showed $0.01644 as "at most $0.0164", below the bound itself.
 */

const bounded: CompactionFacts = { ...confirmed, attribution: "upper_bound", recacheUsd: 0.01644 };

describe("8A06: ceilFixed and formatUsdUpperBound", () => {
  it.each([
    [0.01644, 4, "0.0165"],
    [0.0164, 4, "0.0164"],
    [0.01640001, 4, "0.0165"],
    [0.01639999, 4, "0.0164"],
    [1.234, 2, "1.24"],
    [1.23, 2, "1.23"],
    [0, 4, "0.0000"],
  ])("%s at %s places is %s", (n, places, expected) => {
    expect(ceilFixed(n, places)).toBe(expected);
  });

  it("formats dollars like formatUsd, rounded up", () => {
    expect(formatUsdUpperBound(0.01644)).toBe("$0.0165");
    expect(formatUsdUpperBound(2.341)).toBe("$2.35");
  });
});

describe("8A06: every renderer rounds an upper bound up", () => {
  it("the inspector's one-time cost", () => {
    expect(compactionFigures(bounded).find((f) => f.label === "One-time cost")?.value).toBe("at most $0.0165");
    // An exact figure keeps nearest rounding.
    expect(compactionFigures({ ...bounded, attribution: undefined }).find((f) => f.label === "One-time cost")?.value).toBe(
      "$0.0164"
    );
  });

  it("the turn list's cost cell", () => {
    const t = turn(3, { kind: "COMPACTED", compaction: bounded, wastedUsd: 0.01644 });
    expect(costLabel(t)).toBe("≤ $0.0165 re-cache");
  });

  it("the wrap-mode line", () => {
    const t = turn(3, { kind: "COMPACTED", compaction: bounded, wastedUsd: 0.01644 });
    expect(formatTurnLine(t)).toContain("($0.0165)");
  });

  it("the text report's compaction line", () => {
    const report = {
      session: { compactionCount: 1, compactionRecacheTokens: 5000, compactionRecacheUsd: 0.01644, compactionRecacheUpperBoundCount: 1 },
      turns: [],
    } as unknown as SessionReportPayload;
    expect(formatNotBreakLines(report).join("\n")).toContain("one-time re-cache at most $0.0165, 5,000 tok");
  });
});
