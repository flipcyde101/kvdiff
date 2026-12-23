import type { CacheDiagnosis, SessionSummary, TurnSummary } from "../../src/types.js";

/** A three-turn session with one break and no compaction, for the report tests; `over` states what a test is about. */
export function shareSession(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "s",
    label: "s",
    command: null,
    healed: false,
    createdAtMs: Date.UTC(2026, 11, 18),
    turnCount: 3,
    avgCacheHitRate: 0.9,
    weightedCacheHitRate: 0.9,
    hitRateTurnCount: 2,
    totalCostUsd: 1,
    knownCostUsd: 1,
    pricedTurnCount: 3,
    localTurnCount: 0,
    unpricedTurnCount: 0,
    unpricedByReason: { unpriced: 0, unmeasured: 0, legacy: 0 },
    priceCoverage: 1,
    totalWastedUsd: 0.04,
    knownWastedUsd: 0.04,
    unpricedWasteTurnCount: 0,
    totalWastedTokens: 4_000,
    totalWastedMs: 0,
    breakCount: 1,
    compactionCount: 0,
    compactionRecacheUsd: 0,
    compactionRecacheTokens: 0,
    cacheReadCostUsd: null,
    cacheWriteCostUsd: null,
    uncachedInputCostUsd: null,
    ...over,
  };
}

/** Turn `turnIndex` of that session with this diagnosis. */
export function shareTurn(turnIndex: number, d: Partial<CacheDiagnosis>, over: Partial<TurnSummary> = {}): TurnSummary {
  return {
    id: turnIndex,
    sessionId: "s",
    turnIndex,
    timestampMs: Date.UTC(2026, 11, 18) + turnIndex * 60_000,
    provider: "anthropic",
    endpoint: "/v1/messages",
    model: "claude-sonnet-5-5",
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

/** One recorded compaction beside the break, on an OpenAI model. */
export const compactedSession = (over: Partial<SessionSummary> = {}): SessionSummary =>
  shareSession({
    turnCount: 4, hitRateTurnCount: 3, pricedTurnCount: 4, totalWastedUsd: 0.3767, knownWastedUsd: 0.3767, totalWastedTokens: 109_200,
    compactionCount: 1, compactionRecacheUsd: 0.0164, compactionRecacheTokens: 4_000, ...over,
  });
export const openAiTurn = (turnIndex: number, d: Partial<CacheDiagnosis>, over: Partial<TurnSummary> = {}): TurnSummary =>
  shareTurn(turnIndex, d, { provider: "openai", endpoint: "/v1/responses", model: "gpt-5.4", ...over });
