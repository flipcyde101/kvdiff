import { describe, expect, it } from "vitest";
import { formatTurnLine } from "../src/launcher/hud.js";
import { floorFixed, lossIsLowerBound } from "../src/report/measure-labels.js";
import { costLabel, costLabelSpoken, turnLossLabel } from "../ui/src/labels.js";
import type { CompactionFacts } from "../src/types.js";
import { possible, turn } from "./helpers/field-fixtures.js";

/*
 * Lane Q's compaction accounting: when the counts prove part of a compaction's kept prefix was
 * missed (compaction.keptShortfallTokens), the turn's loss is only that proven part, a minimum.
 * Every per-turn loss figure then reads "at least" and is rounded down at the shown precision.
 */

const shortfall = { ...possible, evidenceGaps: ["prefix_not_served"], prefixService: "short", keptShortfallTokens: 4200 } as unknown as CompactionFacts;
const short = () =>
  turn(6, { kind: "HISTORY_MUTATED", compaction: shortfall, wastedUsd: 0.01266, wastedTokens: 4200, byteOffset: 10, jsonPath: "$.messages[0]" });
const plainMiss = () => turn(6, { kind: "HISTORY_MUTATED", compaction: possible, wastedUsd: 0.01266, wastedTokens: 4200, byteOffset: 10, jsonPath: "$.messages[0]" });

describe("a proven kept-prefix shortfall is a minimum", () => {
  it("lossIsLowerBound and floorFixed", () => {
    expect(lossIsLowerBound(short().diagnosis)).toBe(true);
    expect(lossIsLowerBound(plainMiss().diagnosis)).toBe(false);
    expect(lossIsLowerBound({})).toBe(false);
    expect(floorFixed(0.01266, 4)).toBe("0.0126");
    expect(floorFixed(0.0126, 4)).toBe("0.0126");
  });

  it("the inspector and the turn list say at least, rounded down", () => {
    expect(turnLossLabel(short())).toBe("at least $0.0126");
    expect(costLabel(short())).toBe("≥ $0.0126 lost");
    expect(costLabelSpoken(short())).toBe("at least $0.0126 lost");
    expect(turnLossLabel(plainMiss())).toBe("$0.0127");
  });

  it("a token-only shortfall says at least too", () => {
    const t = turn(6, { kind: "HISTORY_MUTATED", compaction: shortfall, wastedUsd: null, wastedTokens: 4200, byteOffset: 10, jsonPath: "$.messages[0]" });
    expect(turnLossLabel(t)).toMatch(/^at least 4,200 tok/);
    expect(costLabel(t)).toBe("≥ 4,200 tok");
  });

  it("the wrap-mode line says at least", () => {
    const line = formatTurnLine(short());
    expect(line).toContain("wasted at least -$0.0126");
    expect(line).toContain("re-read at least 4,200 tok");
    expect(formatTurnLine(plainMiss())).toContain("wasted -$0.0127");
  });
});

