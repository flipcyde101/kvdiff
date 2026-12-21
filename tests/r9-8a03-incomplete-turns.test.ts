import { describe, expect, it } from "vitest";
import { evaluateCiGates } from "../src/cli.js";
import type { SessionSummary } from "../src/types.js";
import { turn } from "./helpers/field-fixtures.js";

/*
 * Astra round 9 8A03: --fail-on-compaction reported insufficient data when the session's turns
 * were not supplied at all, but an empty or shorter list than the session recorded still passed:
 * a possible compaction on a missing turn cannot be seen, so the pass proved nothing. The gate now
 * needs every recorded turn (by its index) before it can pass; a confirmed failure still outranks
 * the missing data.
 */

const summary = (over: Partial<SessionSummary> = {}): SessionSummary =>
  ({ turnCount: 3, breakCount: 0, compactionCount: 0, weightedCacheHitRate: 0.9, ...over }) as unknown as SessionSummary;
const gates = { failOnBreak: false, failOnCompaction: true };
const plain = (i: number) => turn(i, { kind: "NONE", byteOffset: null, jsonPath: null, wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.97 });

describe("8A03 (round 9): an incomplete turn list cannot pass the compaction gate", () => {
  it.each([
    ["an empty list", []],
    ["the first two of three turns", [plain(1), plain(2)]],
    ["three entries for two distinct turns", [plain(1), plain(2), plain(2)]],
  ])("%s: insufficient data", (_label, turns) => {
    const result = evaluateCiGates(summary(), gates, undefined, turns);
    expect(result.status).toBe("insufficient_data");
    expect(result.reasons).toEqual([`--fail-on-compaction cannot be checked: ${new Set(turns.map((t) => t.turnIndex)).size} of the session's 3 turns were supplied`]);
  });

  it("control: every recorded turn passes", () => {
    expect(evaluateCiGates(summary(), gates, undefined, [plain(1), plain(2), plain(3)])).toEqual({ status: "passed", passed: true, reasons: [] });
  });

  it("control: a turn recorded after the summary was read does not block a pass", () => {
    expect(evaluateCiGates(summary(), gates, undefined, [plain(1), plain(2), plain(3), plain(4)]).status).toBe("passed");
  });

  it("control: a confirmed compaction still fails with a short list", () => {
    expect(evaluateCiGates(summary({ compactionCount: 1 }), gates, undefined, [plain(1)]).status).toBe("failed");
  });

  it("control: omitted turns keep their own reason", () => {
    expect(evaluateCiGates(summary(), gates).reasons).toEqual(["--fail-on-compaction cannot be checked: the session's turns were not supplied"]);
  });
});
