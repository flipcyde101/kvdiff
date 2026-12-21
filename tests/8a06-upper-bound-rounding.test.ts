import { describe, expect, it } from "vitest";
import { formatNotBreakLines, type SessionReportPayload } from "../src/cli.js";
import { formatTurnLine } from "../src/launcher/hud.js";
import { ceilFixed, formatUsdUpperBound } from "../src/report/measure-labels.js";
import { compactionFigures, compactionRecacheLabel, costLabel } from "../ui/src/labels.js";
import { KvStore } from "../src/store.js";
import { seedDemoSession } from "../src/demo/fixture.js";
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

describe("Astra r9 8A06: no tolerance lets an upper bound round down", () => {
  it("a value a hair above a shown step rounds up to the next one", () => {
    expect(ceilFixed(0.01640000005, 4)).toBe("0.0165");
    expect(ceilFixed(2.3400000001, 2)).toBe("2.35");
    expect(formatUsdUpperBound(0.01640000005)).toBe("$0.0165");
  });

  it("exact steps stay, values just below them round to them", () => {
    expect(ceilFixed(0.0164, 4)).toBe("0.0164");
    expect(ceilFixed(0.01639999995, 4)).toBe("0.0164");
    expect(ceilFixed(2.34, 2)).toBe("2.34");
    expect(ceilFixed(0.1 + 0.2, 1)).toBe("0.4");
  });

  it("the shown figure is never below the value, at two and four places", () => {
    let seed = 7;
    const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 20_000; i++) {
      const n = next() * (i % 2 === 0 ? 1 : 50);
      for (const places of [2, 4]) {
        const shown = ceilFixed(n, places);
        expect(Number(shown)).toBeGreaterThanOrEqual(n);
        // Never more than one step above.
        expect(Number(shown) - n).toBeLessThanOrEqual(10 ** -places + 1e-12);
      }
    }
  });
});

describe("Neon S07: the two surfaces 8A06 missed round an upper bound up too", () => {
  it("the UI's session re-cache line", () => {
    const s = { compactionCount: 1, compactionRecacheUsd: 0.01644, compactionRecacheTokens: 4_800, compactionRecacheUpperBoundCount: 1 };
    const exact = { ...s, compactionRecacheUpperBoundCount: 0 };
    expect(compactionRecacheLabel(s)).toBe("+ at most $0.0165 compaction re-cache (expected)");
    expect(compactionRecacheLabel(exact)).toBe("+ $0.0164 compaction re-cache (expected)");
  });

  it("the demo's turn 17 summary agrees with its own figures", () => {
    const store = new KvStore(":memory:");
    const id = seedDemoSession(store);
    const t17 = store.getSessionTurns(id)[16];
    store.close();
    expect(t17.diagnosis.kind).toBe("COMPACTED");
    expect(t17.diagnosis.summary).toContain("a one-time cost of at most $0.0165 over cache reads");
    expect(compactionFigures(t17.diagnosis.compaction!).find((f) => f.label === "One-time cost")?.value).toBe("at most $0.0165");
  });
});
