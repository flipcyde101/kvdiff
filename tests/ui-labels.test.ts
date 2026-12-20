import { describe, it, expect } from "vitest";
import { KIND_LABEL, costLabel, hitLabel, isBreakTurn, sessionSpendLabel, sessionWastedLabel, turnCostLabel } from "../ui/src/labels.js";
import type { CostStatus, SessionSummary, TurnSummary } from "../src/types.js";

function turn(costUsd: number | null, costStatus: CostStatus, d: Partial<TurnSummary["diagnosis"]> = {}): TurnSummary {
  return {
    id: 1,
    sessionId: "s",
    turnIndex: 2,
    timestampMs: 0,
    provider: costStatus === "local" ? "local-openai" : "openai",
    endpoint: "/v1/chat/completions",
    model: "m",
    statusCode: 200,
    latencyMs: 120,
    healed: false,
    healChanges: [],
    usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 1 },
    costUsd,
    costStatus,
    diagnosis: {
      kind: "NONE",
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "",
      wastedUsd: 0,
      cacheHitRate: 1,
      ...d,
    },
  };
}

function session(over: Partial<SessionSummary>): SessionSummary {
  return {
    id: "s",
    label: "s",
    command: null,
    healed: false,
    createdAtMs: 0,
    turnCount: 4,
    avgCacheHitRate: null,
    weightedCacheHitRate: null,
    hitRateTurnCount: 0,
    totalCostUsd: null,
    knownCostUsd: null,
    pricedTurnCount: 0,
    localTurnCount: 0,
    unpricedTurnCount: 4,
    unpricedByReason: { unpriced: 4, unmeasured: 0, legacy: 0 },
    priceCoverage: 0,
    totalWastedUsd: null,
    knownWastedUsd: null,
    unpricedWasteTurnCount: 0,
    totalWastedTokens: 0,
    totalWastedMs: 0,
    breakCount: 0,
    compactionCount: 0,
    cacheReadCostUsd: null,
    cacheWriteCostUsd: null,
    uncachedInputCostUsd: null,
    ...over,
  };
}

describe("H3: UI cost labels", () => {
  it("a turn without a known price says Price unknown, never $0.0000", () => {
    expect(turnCostLabel(turn(null, "unpriced"))).toEqual({ text: "Price unknown", note: "no verified rate for this model" });
    expect(turnCostLabel(turn(null, "unmeasured")).text).toBe("Price unknown");
    expect(turnCostLabel(turn(null, "unmeasured")).note).toBe("usage counters incomplete");
    expect(turnCostLabel(turn(null, "legacy")).note).toBe("recorded before kvdiff 0.2 without repriceable usage");
  });

  it("local inference is a labelled real $0, a priced turn shows dollars", () => {
    expect(turnCostLabel(turn(0, "local"))).toEqual({ text: "$0 · local", note: null });
    expect(turnCostLabel(turn(0.0123, "priced"))).toEqual({ text: "$0.0123", note: null });
  });

  it("the waterfall cost cell shows tokens, not $0, for an unpriced miss", () => {
    expect(costLabel(turn(null, "unpriced", { kind: "HISTORY_MUTATED", wastedUsd: null, wastedTokens: 9_000 }))).toBe("9,000 tok");
    expect(costLabel(turn(1, "priced", { kind: "HISTORY_MUTATED", wastedUsd: 0.5, wastedTokens: 9_000 }))).toBe("$0.5000 lost");
  });

  it("session spend: $X known + N unpriced turns, Price unknown, or local $0", () => {
    expect(
      sessionSpendLabel(session({ knownCostUsd: 8, pricedTurnCount: 2, unpricedTurnCount: 2, priceCoverage: 0.5 }))
    ).toEqual({ value: "$8.00 known", note: "+ 2 unpriced turns · 50% of turns priced", text: "$8.00 known + 2 unpriced turns" });
    expect(sessionSpendLabel(session({}))).toEqual({ value: "Price unknown", note: "4 turns without a known price", text: "Price unknown" });
    expect(
      sessionSpendLabel(session({ knownCostUsd: 0, totalCostUsd: 0, pricedTurnCount: 4, localTurnCount: 4, unpricedTurnCount: 0, priceCoverage: 1 }))
    ).toEqual({ value: "$0 · local", note: "Local inference", text: "$0 · local" });
    expect(
      sessionSpendLabel(session({ knownCostUsd: 1.5, totalCostUsd: 1.5, pricedTurnCount: 4, unpricedTurnCount: 0, priceCoverage: 1 }))
    ).toEqual({ value: "$1.50", note: null, text: "$1.50" });
  });

  it("session losses: known dollars plus unpriced misses, or tokens when no dollar figure exists", () => {
    expect(sessionWastedLabel(session({ knownWastedUsd: 0.5, unpricedWasteTurnCount: 1, totalWastedTokens: 18_000 }))).toEqual({
      value: "$0.5000 known",
      unpricedNote: "+ 1 unpriced miss",
    });
    expect(sessionWastedLabel(session({ knownWastedUsd: null, unpricedWasteTurnCount: 2, totalWastedTokens: 18_000 }))).toEqual({
      value: "18,000 tok",
      unpricedNote: "price unknown for 2 misses",
    });
    expect(sessionWastedLabel(session({ knownWastedUsd: 0, totalWastedUsd: 0 }))).toEqual({ value: "$0", unpricedNote: null });
  });
});

describe("COMPACTED in the UI labels", () => {
  const compacted = (costUsd: number | null, recacheUsd: number | null) =>
    turn(costUsd, costUsd === null ? "unpriced" : "priced", {
      kind: "COMPACTED",
      wastedUsd: recacheUsd,
      wastedTokens: 6_500,
      cacheHitRate: 0.73,
      compaction: {
        messagesBefore: 20,
        messagesAfter: 2,
        keptMessages: 0,
        replacedMessages: 20,
        keptPrefixTokens: 18_000,
        rewrittenTokens: 6_500,
        recacheUsd,
        expected: true,
      },
    });

  it("is not a break turn and its hit rate is not shown hot", () => {
    expect(isBreakTurn(compacted(0.1, 0.02))).toBe(false);
    expect(hitLabel(compacted(0.1, 0.02))).toEqual({ text: "73%", tone: "plain" });
  });

  it("labels the cost as a one-time re-cache, not a loss", () => {
    expect(costLabel(compacted(0.1, 0.0222))).toBe("$0.0222 re-cache");
    expect(costLabel(compacted(null, null))).toBe("6,500 tok re-cache");
  });

  it("names the kind in plain words", () => {
    expect(KIND_LABEL.COMPACTED).toBe("Context compacted");
  });
});
