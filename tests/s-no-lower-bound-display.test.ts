import { describe, expect, it } from "vitest";
import * as measureLabels from "../src/report/measure-labels.js";
import { formatTurnLine } from "../src/launcher/hud.js";
import { costLabel, costLabelSpoken, turnLossLabel } from "../ui/src/labels.js";
import type { CompactionFacts } from "../src/types.js";
import { possible, turn } from "./helpers/field-fixtures.js";

/*
 * Owner decision, 2026-12-20: no compaction loss is counted in 0.2.0, so no loss is a minimum and
 * nothing reads "at least" (Astra 9A02, 9A03; Neon S02, S17). The lower-bound formatting is gone,
 * and a miss reads its loss exactly, whatever compaction facts its stored diagnosis carries.
 */

const miss = (compaction: CompactionFacts) =>
  turn(6, { kind: "HISTORY_MUTATED", compaction, wastedUsd: 0.01266, wastedTokens: 4200, byteOffset: 10, jsonPath: "$.messages[0]" });
// The shape lane Q's build stored, read structurally by its display code.
const legacyShortfall = { ...possible, evidenceGaps: ["prefix_not_served"], prefixService: "short", keptShortfallTokens: 4200 } as unknown as CompactionFacts;

describe("no lower-bound loss formatting", () => {
  it("the helpers are gone", () => {
    for (const name of ["floorFixed", "formatUsdLowerBound", "lossIsLowerBound", "LOWER_BOUND_PREFIX"]) {
      expect(name in measureLabels).toBe(false);
    }
  });

  for (const [label, c] of [["a possible-compaction note", possible], ["a stored shortfall", legacyShortfall]] as const) {
    it(`a miss with ${label} reads its loss exactly`, () => {
      const t = miss(c);
      expect(turnLossLabel(t)).toBe("$0.0127");
      expect(costLabel(t)).toBe("$0.0127 lost");
      expect(costLabelSpoken(t)).toBe("$0.0127 lost");
      const line = formatTurnLine(t);
      expect(line).toContain("wasted -$0.0127");
      expect(line).toContain("re-read 4,200 tok");
      expect(line).not.toMatch(/at least/);
    });
  }
});
