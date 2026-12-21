import { describe, expect, it } from "vitest";
import { possibleCompactionNote } from "../ui/src/labels.js";
import { buildShareModel, renderHtml, renderMarkdown } from "../src/report/share.js";
import type { SessionSummary } from "../src/types.js";
import { possible, SECRET, turn } from "./helpers/field-fixtures.js";

// A possible-compaction note ends by saying how the turn was accounted for. That is the turn's own
// result: only a turn that counts as a break was "counted as an ordinary miss". A cache hit, a
// turn with no comparison and an incomplete generation carry the same note and count no miss.

const GAPS = "no compaction summary marker; baseline not the proven predecessor";

describe("UI: a possible-compaction note follows the turn's own accounting", () => {
  it("a counted miss is an ordinary miss, not an expected re-cache", () => {
    const detail = possibleCompactionNote(turn(5, { compaction: possible }))?.detail;
    expect(detail).toBe(
      `The history is shaped like a context compaction (12 → 4 messages), but the evidence is partial: ${GAPS}. ` +
        "kvdiff counts it as an ordinary miss, not an expected re-cache."
    );
  });

  it("a cache hit counts no miss", () => {
    const hit = turn(6, { kind: "NONE", byteOffset: null, jsonPath: null, wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.97, compaction: possible });
    const detail = possibleCompactionNote(hit)?.detail ?? "";
    expect(detail).toContain("12 → 4 messages");
    expect(detail).toContain(GAPS);
    expect(detail).not.toMatch(/ordinary miss/);
    expect(detail).toMatch(/kvdiff does not treat it as an expected re-cache, and counts no miss on this turn\.$/);
  });

  it("a turn whose loss is not measured counts no miss, and names no gap it does not have", () => {
    const unmeasured = turn(7, {
      kind: "NONE",
      byteOffset: null,
      jsonPath: null,
      wastedUsd: null,
      wastedTokens: undefined,
      cacheHitRate: 0.9,
      compaction: { ...possible, evidenceGaps: [] },
    });
    const detail = possibleCompactionNote(unmeasured)?.detail ?? "";
    expect(detail).toBe(
      "The history is shaped like a context compaction (12 → 4 messages), but the evidence is partial. " +
        "kvdiff does not treat it as an expected re-cache, and counts no miss on this turn."
    );
  });

  it("a turn with no comparison counts no miss", () => {
    const first = turn(1, { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, wastedUsd: null, wastedTokens: undefined, cacheHitRate: null, compaction: possible });
    expect(possibleCompactionNote(first)?.detail).toMatch(/counts no miss on this turn\.$/);
  });

  it("an incomplete generation counts no miss: its counters are partial", () => {
    for (const generationStatus of ["provider_error", "unterminated"] as const) {
      const cut = turn(8, { compaction: possible }, { generationStatus });
      const detail = possibleCompactionNote(cut)?.detail ?? "";
      expect(detail).not.toMatch(/ordinary miss/);
      expect(detail).toMatch(/counts no miss on this turn\.$/);
    }
  });

  it("a confirmed compaction still has no such note", () => {
    const done = turn(9, { kind: "COMPACTED", compaction: { ...possible, confidence: "confirmed", evidenceGaps: undefined, expected: true } });
    expect(possibleCompactionNote(done)).toBeNull();
  });
});

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "s", label: SECRET, command: SECRET, healed: false, createdAtMs: Date.UTC(2026, 11, 18), turnCount: 3,
    avgCacheHitRate: 0.6, weightedCacheHitRate: 0.6, hitRateTurnCount: 1, totalCostUsd: 0.02, knownCostUsd: 0.02,
    pricedTurnCount: 2, localTurnCount: 0, unpricedTurnCount: 1, unpricedByReason: { unpriced: 0, unmeasured: 1, legacy: 0 },
    priceCoverage: 0.67, totalWastedUsd: 0.02, knownWastedUsd: 0.02, unpricedWasteTurnCount: 0, totalWastedTokens: 4000,
    totalWastedMs: 0, breakCount: 1, compactionCount: 0, compactionRecacheUsd: 0, compactionRecacheTokens: 0,
    cacheReadCostUsd: null, cacheWriteCostUsd: null, uncachedInputCostUsd: null, ...over,
  };
}

describe("share report: the possible-compaction qualifier follows the turn's own accounting", () => {
  const turns = [
    turn(1, { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: null }),
    turn(2, { compaction: possible }),
    turn(3, { compaction: possible }, { generationStatus: "provider_error" }),
  ];
  const model = () => buildShareModel({ session: session(), turns }, { includeExcerpts: false, version: "9.9.9" });

  it("a counted miss: counted as an ordinary miss", () => {
    expect(model().breaks.find((b) => b.turn === 2)!.qualifiers).toContain(
      `possible compaction (12 → 4 messages), evidence partial: ${GAPS}; counted as an ordinary miss`
    );
  });

  it("an incomplete generation: listed, but not said to be counted", () => {
    const qualifiers = model().breaks.find((b) => b.turn === 3)!.qualifiers;
    expect(qualifiers.some((q) => /not counted in the session totals/.test(q))).toBe(true);
    expect(qualifiers).toContain(`possible compaction (12 → 4 messages), evidence partial: ${GAPS}; not an expected re-cache`);
    expect(qualifiers.join(" | ")).not.toMatch(/counted as an ordinary miss/);
  });

  it("markdown and HTML say it once each way, with no prompt text", () => {
    for (const out of [renderMarkdown(model()), renderHtml(model())]) {
      expect(out.match(/counted as an ordinary miss/g) ?? []).toHaveLength(1);
      expect(out.match(/not an expected re-cache/g) ?? []).toHaveLength(1);
      expect(out).not.toContain(SECRET);
    }
  });
});
