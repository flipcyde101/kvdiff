import { describe, expect, it } from "vitest";
import { buildShareModel, renderHtml, renderMarkdown } from "../src/report/share.js";
import type { SessionSummary } from "../src/types.js";
import { conflictUsage, possible, SECRET, turn } from "./helpers/field-fixtures.js";

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "s", label: SECRET, command: SECRET, healed: false, createdAtMs: Date.UTC(2026, 11, 18), turnCount: 4,
    avgCacheHitRate: 0.6, weightedCacheHitRate: 0.6, hitRateTurnCount: 2, totalCostUsd: null, knownCostUsd: 0.03,
    pricedTurnCount: 3, localTurnCount: 0, unpricedTurnCount: 1, unpricedByReason: { unpriced: 0, unmeasured: 1, legacy: 0 },
    priceCoverage: 0.75, totalWastedUsd: 0.04, knownWastedUsd: 0.04, unpricedWasteTurnCount: 0, totalWastedTokens: 8000,
    totalWastedMs: 0, breakCount: 2, compactionCount: 0, compactionRecacheUsd: 0, compactionRecacheTokens: 0,
    cacheReadCostUsd: null, cacheWriteCostUsd: null, uncachedInputCostUsd: null, ...over,
  };
}

describe("share report: the new fields, redacted by default", () => {
  const turns = [
    turn(1, { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: null }),
    turn(2, { compaction: possible, baselineInferred: true }),
    turn(3, { kind: "TOOL_MUTATED", excerptProvenance: "unverified", prevTurnIndex: null }),
    turn(4, { kind: "USAGE_UNAVAILABLE", cacheHitRate: null, wastedUsd: null, wastedTokens: undefined }, { usage: conflictUsage, costUsd: null, costStatus: "unmeasured" }),
  ];

  it("model: possible compaction and inferred baseline as break qualifiers, conflicts per turn", () => {
    const m = buildShareModel({ session: session(), turns }, { includeExcerpts: false, version: "9.9.9" });
    const b2 = m.breaks.find((b) => b.turn === 2)!;
    expect(b2.baselineInferred).toBe(true);
    expect(b2.qualifiers).toContain(
      "possible compaction (12 → 4 messages), evidence partial: no compaction summary marker; baseline not the proven predecessor; counted as an ordinary miss"
    );
    expect(m.breaks.find((b) => b.turn === 3)!.baselineInferred).toBe(false);
    expect(m.usageConflicts).toEqual([
      { turn: 4, text: "cache-write count above the prompt left after cache reads: 1,200 reported, 500 used" },
    ]);
  });

  it("markdown and HTML show them, and no prompt-derived text", () => {
    const m = buildShareModel({ session: session(), turns }, { includeExcerpts: false, version: "9.9.9" });
    for (const out of [renderMarkdown(m), renderHtml(m)]) {
      expect(out).toContain("comparison turn inferred, not proven");
      expect(out).toContain("possible compaction");
      expect(out).toContain("1,200 reported, 500 used");
      expect(out).toContain("unmeasured");
      expect(out).not.toContain(SECRET);
      expect(out).not.toContain("source not recorded");
    }
  });

  it("with --include-excerpts an unverified excerpt says its source turn was not recorded", () => {
    const m = buildShareModel({ session: session(), turns }, { includeExcerpts: true, version: "9.9.9" });
    expect(m.breaks.find((b) => b.turn === 3)!.excerptSourceNote).toBe("excerpt source turn not recorded (older kvdiff build)");
    expect(m.breaks.find((b) => b.turn === 2)!.excerptSourceNote).toBeNull();
    expect(renderMarkdown(m)).toContain("excerpt source turn not recorded");
    expect(renderHtml(m)).toContain("excerpt source turn not recorded");
  });
});
