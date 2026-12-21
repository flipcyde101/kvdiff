import { describe, expect, it } from "vitest";
import { evaluateCiGates } from "../src/cli.js";
import type { SessionSummary } from "../src/types.js";
import { turn } from "./helpers/field-fixtures.js";

/**
 * Astra 8A03 (round 11): --fail-on-compaction needs every turn the session recorded. Counting the
 * distinct turn indexes of the list supplied proved nothing about which turns they were: turns of
 * another session, or repeats of one turn, passed for the session's own. The supplied turns now
 * count only when they belong to the session, each recorded turn (row) once.
 */

const summary = { id: "s", turnCount: 3, breakCount: 0, compactionCount: 0, weightedCacheHitRate: 0.9 } as unknown as SessionSummary;
const gates = { failOnBreak: false, failOnCompaction: true };
const hit = (i: number, over: Parameters<typeof turn>[2] = {}) =>
  turn(i, { kind: "NONE", byteOffset: null, jsonPath: null, wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.97 }, over);

describe("8A03: the compaction gate counts the session's own turns", () => {
  it("another session's turns do not stand in for this one's", () => {
    const gate = evaluateCiGates(summary, gates, undefined, [hit(0), hit(1, { sessionId: "other" }), hit(2, { sessionId: "other" })]);
    expect(gate.status).toBe("insufficient_data");
    expect(gate.reasons.join(" ")).toContain("1 of the session's 3 turns were supplied");
  });

  it("one turn listed twice counts once", () => {
    const gate = evaluateCiGates(summary, gates, undefined, [hit(0), hit(1), hit(1)]);
    expect(gate.status).toBe("insufficient_data");
  });

  it("two recorded turns that share an index both count", () => {
    const gate = evaluateCiGates(summary, gates, undefined, [hit(0), hit(1), hit(1, { id: 99 })]);
    expect(gate).toEqual({ status: "passed", passed: true, reasons: [] });
  });

  it("control: all three of the session's turns pass", () => {
    expect(evaluateCiGates(summary, gates, undefined, [hit(0), hit(1), hit(2)])).toEqual({ status: "passed", passed: true, reasons: [] });
  });
});
