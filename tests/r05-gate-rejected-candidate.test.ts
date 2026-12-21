import { describe, expect, it } from "vitest";
import { evaluateCiGates } from "../src/cli.js";
import type { CompactionCandidateRejection, CompactionEvidenceGap, SessionSummary } from "../src/types.js";
import { turn } from "./helpers/field-fixtures.js";

/*
 * Neon R05 (gate part) and Astra 8A03. A compaction candidate the store did not use leaves no
 * `compaction` facts on the turn, only `compactionCandidateRejected`. When the reason is
 * `evidence_incomplete` (shaped like a compaction, a check failed) or `not_judged` (nothing could
 * judge it), the run may have compacted, so --fail-on-compaction must report insufficient data
 * (exit 3) instead of passing. `opener_sent_before` and `not_compaction` are judged answers and
 * leave the gate passing. A caller that does not supply the turns cannot get a pass either.
 */

const summary = (over: Partial<SessionSummary> = {}): SessionSummary =>
  ({ turnCount: 3, breakCount: 0, compactionCount: 0, weightedCacheHitRate: 0.9, ...over }) as unknown as SessionSummary;
const gates = { failOnBreak: false, failOnCompaction: true };
const plain = (i: number) => turn(i, { kind: "NONE", byteOffset: null, jsonPath: null, wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.97 });
type Rejection = { reason: CompactionCandidateRejection["reason"]; evidenceGaps?: readonly CompactionEvidenceGap[] };
const rejected = (i: number, { reason, evidenceGaps }: Rejection) =>
  turn(i, {
    kind: "FIRST_TURN",
    byteOffset: null,
    jsonPath: null,
    wastedUsd: null,
    wastedTokens: 0,
    cacheHitRate: 0.1,
    compactionCandidateRejected: {
      candidateTurnIndex: i - 1,
      link: "predecessor",
      reason,
      ...(evidenceGaps ? { evidenceGaps: [...evidenceGaps] } : {}),
    },
  });

describe("R05: --fail-on-compaction and a rejected compaction candidate", () => {
  it.each([
    ["evidence_incomplete", { reason: "evidence_incomplete", evidenceGaps: ["too_many_new_items"] }],
    ["evidence_incomplete without gaps", { reason: "evidence_incomplete" }],
    ["not_judged", { reason: "not_judged" }],
  ] as const)("%s: insufficient data, never a pass", (_name, r) => {
    const result = evaluateCiGates(summary(), gates, undefined, [plain(1), plain(2), rejected(3, r)]);
    expect(result.status).toBe("insufficient_data");
    expect(result.reasons.join("\n")).toMatch(/--fail-on-compaction cannot be checked: turn 3 .*compaction/);
  });

  it.each(["opener_sent_before", "not_compaction"] as const)("%s: a judged answer, the gate passes", (reason) => {
    expect(evaluateCiGates(summary(), gates, undefined, [plain(1), plain(2), rejected(3, { reason })])).toEqual({
      status: "passed",
      passed: true,
      reasons: [],
    });
  });

  it("a confirmed compaction still fails the gate beside an unjudged candidate", () => {
    const result = evaluateCiGates(summary({ compactionCount: 1 }), gates, undefined, [plain(1), rejected(2, { reason: "not_judged" })]);
    expect(result.status).toBe("failed");
  });

  it("names a not-judged and an incomplete candidate in one reason each", () => {
    const result = evaluateCiGates(summary({ turnCount: 4 }), gates, undefined, [
      plain(1),
      rejected(2, { reason: "not_judged" }),
      plain(3),
      rejected(4, { reason: "evidence_incomplete", evidenceGaps: ["small_history"] }),
    ]);
    expect(result.status).toBe("insufficient_data");
    expect(result.reasons).toHaveLength(2);
    expect(result.reasons.some((r) => r.includes("turn 2") && r.includes("could not be judged"))).toBe(true);
    expect(result.reasons.some((r) => r.includes("turn 4") && r.includes("evidence is partial"))).toBe(true);
  });
});

describe("8A03: the gate needs the session's turns", () => {
  it("without the turns it reports insufficient data instead of passing", () => {
    const result = evaluateCiGates(summary(), gates);
    expect(result.status).toBe("insufficient_data");
    expect(result.reasons).toEqual(["--fail-on-compaction cannot be checked: the session's turns were not supplied"]);
  });

  it("control: a confirmed compaction fails even without the turns", () => {
    expect(evaluateCiGates(summary({ compactionCount: 1 }), gates).status).toBe("failed");
  });

  it("control: an empty session still says no turns were recorded", () => {
    expect(evaluateCiGates(summary({ turnCount: 0 }), gates, undefined, []).reasons).toEqual([
      "--fail-on-compaction cannot be checked: no turns were recorded",
    ]);
  });
});
