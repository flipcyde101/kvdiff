import { describe, expect, it } from "vitest";
import { evaluateCiGates } from "../src/cli.js";
import type { CompactionFacts, SessionSummary } from "../src/types.js";
import { possible, turn } from "./helpers/field-fixtures.js";

/*
 * Neon round 6 V15: the compaction gate counted each recorded row once for the coverage check, but
 * listed the possible compactions from the raw list, so one row supplied twice read "2 reported as
 * possible compactions: turns 5, 5".
 */

const summary = { id: "s", turnCount: 1, breakCount: 0, compactionCount: 0, weightedCacheHitRate: 0.9 } as unknown as SessionSummary;
const gates = { failOnBreak: false, failOnCompaction: true };
const noted = turn(5, { kind: "NONE", byteOffset: null, jsonPath: null, wastedUsd: null, wastedTokens: 0, cacheHitRate: 0.85, compaction: { ...possible, evidenceGaps: [] } as CompactionFacts }, { sessionId: "s" });

describe("V15: a row supplied twice is one possible compaction", () => {
  it("listed twice", () => {
    expect(evaluateCiGates(summary, gates, undefined, [noted, noted]).reasons).toEqual([
      "context compactions detected (1 > 0; 1 reported as a possible compaction: turn 5)",
    ]);
  });

  it("control: listed once", () => {
    expect(evaluateCiGates(summary, gates, undefined, [noted]).reasons).toEqual([
      "context compactions detected (1 > 0; 1 reported as a possible compaction: turn 5)",
    ]);
  });
});
