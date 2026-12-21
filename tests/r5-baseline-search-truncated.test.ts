import { describe, expect, it } from "vitest";
import { inspectorLocation } from "../ui/src/labels.js";
import { buildShareModel, renderHtml, renderMarkdown } from "../src/report/share.js";
import type { CacheDiagnosis, SessionSummary, TurnSummary } from "../src/types.js";

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "s",
    label: "s",
    command: null,
    healed: false,
    createdAtMs: Date.UTC(2026, 11, 18),
    turnCount: 4,
    avgCacheHitRate: 0.9,
    weightedCacheHitRate: 0.9,
    hitRateTurnCount: 3,
    totalCostUsd: 1,
    knownCostUsd: 1,
    pricedTurnCount: 4,
    localTurnCount: 0,
    unpricedTurnCount: 0,
    unpricedByReason: { unpriced: 0, unmeasured: 0, legacy: 0 },
    priceCoverage: 1,
    totalWastedUsd: 0.3767,
    knownWastedUsd: 0.3767,
    unpricedWasteTurnCount: 0,
    totalWastedTokens: 109_200,
    totalWastedMs: 0,
    breakCount: 1,
    compactionCount: 1,
    compactionRecacheUsd: 0.0164,
    compactionRecacheTokens: 4_000,
    cacheReadCostUsd: null,
    cacheWriteCostUsd: null,
    uncachedInputCostUsd: null,
    ...over,
  };
}

function turn(turnIndex: number, d: Partial<CacheDiagnosis>, over: Partial<TurnSummary> = {}): TurnSummary {
  return {
    id: turnIndex,
    sessionId: "s",
    turnIndex,
    timestampMs: Date.UTC(2026, 11, 18) + turnIndex * 60_000,
    provider: "openai",
    endpoint: "/v1/responses",
    model: "gpt-5.4",
    statusCode: 200,
    latencyMs: 100,
    healed: false,
    healChanges: [],
    usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 1 },
    costUsd: 0.01,
    costStatus: "priced",
    ...over,
    diagnosis: {
      kind: "NONE",
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "",
      wastedUsd: 0,
      cacheHitRate: 0.9,
      ...d,
    },
  };
}

const build = (s: SessionSummary, turns: TurnSummary[]) =>
  buildShareModel({ session: s, turns }, { includeExcerpts: false, version: "9.9.9" });

/**
 * A first turn left uncompared because the bounded ancestor search stopped at its limit says so:
 * "comparison search stopped early", in the share reports and the inspector.
 */
describe("baselineSearchTruncated is shown", () => {
  const turns = [
    turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
    turn(2, { kind: "FIRST_TURN", cacheHitRate: 0, baselineUnreliable: true }),
    turn(3, { kind: "FIRST_TURN", cacheHitRate: 0, baselineUnreliable: true, baselineSearchTruncated: true }),
  ];

  it("share reports list the turns whose search stopped early", () => {
    const m = build(session({ compactionCount: 0 }), turns);
    expect(m.unreliableBaselineTurns).toEqual([2, 3]);
    expect(m.truncatedBaselineSearchTurns).toEqual([3]);
    expect(renderMarkdown(m)).toContain(
      "| No reliable comparison turn | turns 2, 3 (not compared: no proven parent; comparison search stopped early for turn 3) |"
    );
    expect(renderHtml(m)).toContain("comparison search stopped early for turn 3");
  });

  it("without a truncated search the wording is unchanged", () => {
    const m = build(session({ compactionCount: 0 }), turns.slice(0, 2));
    expect(m.truncatedBaselineSearchTurns).toEqual([]);
    expect(renderMarkdown(m)).toContain("| No reliable comparison turn | turn 2 (not compared: no proven parent) |");
    expect(renderHtml(m)).not.toContain("stopped early");
  });

  it("the inspector says the comparison search stopped early", () => {
    expect(inspectorLocation(turns[2].diagnosis).note?.detail).toContain("comparison search stopped early");
    expect(inspectorLocation(turns[1].diagnosis).note?.detail).not.toContain("stopped early");
  });
});
