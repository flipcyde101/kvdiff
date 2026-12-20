import type { CacheDiagnosis, CompactionFacts, TokenUsage, TurnSummary } from "../../src/types.js";

/** Turns carrying the 0.2.0 diagnosis and usage fields the UI and share reports surface. */
export const SECRET = "SECRET-PROMPT-WORDS";

export function turn(turnIndex: number, d: Partial<CacheDiagnosis> = {}, over: Partial<TurnSummary> = {}): TurnSummary {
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
    usage: {
      inputTokens: 100,
      cacheReadTokens: 900,
      cacheWriteTokens: 0,
      outputTokens: 1,
      totalPromptTokens: 1000,
      usageAvailable: true,
      reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true },
    },
    costUsd: 0.01,
    costStatus: "priced",
    ...over,
    diagnosis: {
      kind: "HISTORY_MUTATED",
      byteOffset: 120,
      jsonPath: "$.messages[3].content",
      prevSnippet: `${SECRET} before`,
      currSnippet: `${SECRET} after`,
      summary: `${SECRET} summary`,
      wastedUsd: 0.02,
      wastedTokens: 4000,
      cacheHitRate: 0.4,
      ...d,
    },
  };
}

export const possible: CompactionFacts = {
  messagesBefore: 12,
  messagesAfter: 4,
  keptMessages: 1,
  replacedMessages: 10,
  keptPrefixTokens: 3000,
  uncachedTokens: 9000,
  rewrittenTokens: 7000,
  newContentTokens: 2000,
  attribution: "estimated",
  recacheUsd: null,
  confidence: "possible",
  evidenceGaps: ["no_summary_marker", "baseline_not_proven"],
  expected: false,
};

export const confirmed: CompactionFacts = { ...possible, confidence: "confirmed", evidenceGaps: undefined, expected: true, recacheUsd: 0.0123 };

export const conflictUsage: TokenUsage = {
  inputTokens: 0,
  cacheReadTokens: 1500,
  cacheWriteTokens: 500,
  outputTokens: 10,
  totalPromptTokens: 2000,
  usageAvailable: false,
  reported: { prompt: true, cacheRead: true, cacheWrite: false, output: true },
  conflicts: [{ code: "CACHE_WRITE_ABOVE_PROMPT", reported: 1200, used: 500 }],
};
