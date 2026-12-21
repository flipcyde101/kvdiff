import { describe, it, expect } from "vitest";
import {
  KIND_LABEL,
  compactionCountLabel,
  costBreakdownLabel,
  costLabel,
  generationLabel,
  hitLabel,
  isBreakTurn,
  isIncompleteTurn,
  promptCountersLabel,
  sessionSpendLabel,
  sessionWastedLabel,
  turnCostLabel,
  turnLossLabel,
  usageBar,
} from "../ui/src/labels.js";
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
    compactionRecacheUsd: 0,
    compactionRecacheTokens: 0,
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
      tone: "plain",
    });
    expect(sessionWastedLabel(session({ knownWastedUsd: null, unpricedWasteTurnCount: 2, totalWastedTokens: 18_000 }))).toEqual({
      value: "18,000 tok",
      unpricedNote: "price unknown for 2 misses",
      tone: "plain",
    });
    expect(sessionWastedLabel(session({ knownWastedUsd: 0, totalWastedUsd: 0 }))).toEqual({ value: "$0", unpricedNote: null, tone: "plain" });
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

// H3/M4 round 2: every displayed number respects its own availability; zero only for measured zero.
describe("H3/M4: unavailable measurements never read as zero", () => {
  it("unknown session loss with no token figure says Price unknown, not $0", () => {
    expect(sessionWastedLabel(session({ knownWastedUsd: null, unpricedWasteTurnCount: 1, totalWastedTokens: 0 }))).toEqual({
      value: "Price unknown",
      unpricedNote: "1 miss without a known price",
      tone: "muted",
    });
  });

  it("no known loss figure at all is n/a, a measured zero is $0", () => {
    expect(sessionWastedLabel(session({ knownWastedUsd: null, unpricedWasteTurnCount: 0, totalWastedTokens: 0 }))).toEqual({
      value: "n/a",
      unpricedNote: "No turn has a known loss figure",
      tone: "muted",
    });
    // N17: a measured zero is a total (totalWastedUsd 0); a known 0 without a total is "$0 known".
    expect(sessionWastedLabel(session({ knownWastedUsd: 0, totalWastedUsd: 0, unpricedWasteTurnCount: 0, totalWastedTokens: 0 })).value).toBe("$0");
    expect(sessionWastedLabel(session({ knownWastedUsd: 0, totalWastedUsd: null, unpricedWasteTurnCount: 0, totalWastedTokens: 0 })).value).toBe("$0 known");
    expect(sessionWastedLabel(session({ knownWastedUsd: 0, unpricedWasteTurnCount: 2, totalWastedTokens: 0 }))).toEqual({
      value: "$0 known",
      unpricedNote: "+ 2 unpriced misses",
      tone: "plain",
    });
  });

  it("cost components: each null part says unknown, never $0", () => {
    expect(costBreakdownLabel(session({ cacheReadCostUsd: 0.5, cacheWriteCostUsd: null, uncachedInputCostUsd: 0.25 }))).toBe(
      "Read $0.5000 · Write unknown · Uncached $0.2500 · priced turns only"
    );
    expect(
      costBreakdownLabel(session({ cacheReadCostUsd: 1, cacheWriteCostUsd: 0, uncachedInputCostUsd: 0, unpricedTurnCount: 0 }))
    ).toBe("Read $1.00 · Write $0.0000 · Uncached $0.0000");
    expect(costBreakdownLabel(session({}))).toBeNull();
    expect(costBreakdownLabel(session({ cacheReadCostUsd: 0, cacheWriteCostUsd: 0, uncachedInputCostUsd: 0 }))).toBeNull();
  });

  it("prompt counters: an unreported counter reads unknown", () => {
    const usage = {
      inputTokens: 0,
      cacheReadTokens: 1_200,
      cacheWriteTokens: 0,
      outputTokens: 0,
      totalPromptTokens: 1_200,
      usageAvailable: false,
      reported: { prompt: true, cacheRead: true, cacheWrite: false, output: false },
    };
    expect(promptCountersLabel(usage)).toBe("1,200 read · unknown write · 0 uncached");
    expect(promptCountersLabel({ ...usage, reported: undefined })).toBe("unknown read · unknown write · unknown uncached");
    expect(promptCountersLabel({ ...usage, usageAvailable: undefined, reported: undefined })).toBe("1,200 read · 0 write · 0 uncached");
  });

  it("the waterfall bar is drawn only from reported counters", () => {
    const full = { inputTokens: 25, cacheReadTokens: 50, cacheWriteTokens: 25, outputTokens: 1, totalPromptTokens: 100 };
    expect(usageBar(full)).toEqual({ known: true, read: 0.5, write: 0.25, uncached: 0.25 });
    expect(usageBar({ ...full, reported: { prompt: true, cacheRead: true, cacheWrite: false, output: true } })).toEqual({
      known: false,
      read: 0,
      write: 0,
      uncached: 0,
    });
    expect(usageBar({ ...full, usageAvailable: false }).known).toBe(false);
  });

  it("turn loss: unknown when nothing was measured, none only for a measured zero", () => {
    const unavailable = turn(null, "unmeasured", { kind: "USAGE_UNAVAILABLE", wastedUsd: null, cacheHitRate: null });
    unavailable.usage = { ...unavailable.usage, usageAvailable: false };
    expect(turnLossLabel(unavailable)).toBe("unknown");
    expect(turnLossLabel(turn(0.01, "priced", { wastedUsd: 0 }))).toBe("none");
    expect(turnLossLabel(turn(null, "unpriced", { wastedUsd: null, wastedTokens: 0 }))).toBe("none");
    expect(turnLossLabel(turn(null, "unpriced", { kind: "HISTORY_MUTATED", wastedUsd: null, wastedTokens: 9_000 }))).toBe(
      "9,000 tok · price unknown"
    );
    expect(turnLossLabel(turn(1, "priced", { kind: "HISTORY_MUTATED", wastedUsd: 0.5, wastedTokens: 9_000 }))).toBe("$0.5000");
  });
});

// N5: incomplete generations are shown apart from the cache diagnosis and healing.
describe("N5: incomplete generations", () => {
  const failed = (status: "provider_error" | "unterminated" | "complete" | undefined) => {
    const t = turn(0.02, "priced", { kind: "HISTORY_MUTATED", wastedUsd: 0.01, wastedTokens: 4_000, cacheHitRate: 0.4 });
    t.generationStatus = status;
    return t;
  };

  it("names the status in plain words; complete or missing has no tag", () => {
    expect(generationLabel(failed("provider_error"))?.text).toBe("Provider error");
    expect(generationLabel(failed("unterminated"))?.text).toBe("Generation unfinished");
    expect(generationLabel(failed("complete"))).toBeNull();
    expect(generationLabel(failed(undefined))).toBeNull();
    expect(isIncompleteTurn(failed("unterminated"))).toBe(true);
    expect(isIncompleteTurn(failed(undefined))).toBe(false);
  });

  it("hit rate and cost of an incomplete turn are marked partial, not shown as normal", () => {
    expect(hitLabel(failed("provider_error"))).toEqual({ text: "~40%", tone: "muted" });
    expect(costLabel(failed("provider_error"))).toBe("~$0.0100 lost");
    expect(turnCostLabel(failed("unterminated"))).toEqual({ text: "$0.0200", note: "partial usage, generation incomplete" });
    expect(hitLabel(failed("complete"))).toEqual({ text: "40%", tone: "hot" });
    expect(turnLossLabel(failed("provider_error"))).toBe("~$0.0100 · partial");
  });
});

describe("COMPACTED in the session header", () => {
  it("counts compactions apart from breaks, in neutral words", () => {
    expect(compactionCountLabel(0)).toBeNull();
    expect(compactionCountLabel(1)).toBe("1 context compaction (expected)");
    expect(compactionCountLabel(3)).toBe("3 context compactions (expected)");
  });
});
