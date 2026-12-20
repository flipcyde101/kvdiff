export type ProviderKind = "anthropic" | "openai" | "gemini" | "local-openai";

export type CacheBreakKind =
  | "NONE"
  | "FIRST_TURN"
  | "TOOL_REORDER"
  | "TOOL_MUTATED"
  | "VOLATILE_SYSTEM"
  | "TTL_EXPIRED"
  | "LOOKBACK_MISS"
  | "SLOT_EVICTED"
  | "PREFIX_TOO_SHORT"
  | "MODEL_CHANGED"
  | "HISTORY_MUTATED"
  | "USAGE_UNAVAILABLE"
  | "UNKNOWN";

export interface TokenUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalPromptTokens: number;
  /** False when the upstream response returned no usage counters (e.g. OpenAI stream without include_usage). */
  usageAvailable?: boolean;
  /** Anthropic 5-minute ephemeral cache creation tokens (1.25x input rate). */
  cacheWrite5mTokens?: number;
  /** Anthropic 1-hour ephemeral cache creation tokens (2.0x input rate). */
  cacheWrite1hTokens?: number;
  /** Thinking / reasoning tokens reported by Gemini (thoughtsTokenCount) or OpenAI (reasoning_tokens). */
  reasoningTokens?: number;
  /** Local servers (llama.cpp): milliseconds spent evaluating the prompt this turn (timings.prompt_ms). */
  promptMs?: number;
  /** Local servers (llama.cpp): prompt tokens actually evaluated this turn, i.e. not served from cache (timings.prompt_n). */
  promptEvalTokens?: number;
}

export interface CacheDiagnosis {
  kind: CacheBreakKind;
  byteOffset: number | null;
  jsonPath: string | null;
  prevSnippet: string;
  currSnippet: string;
  /** UTF-16 character index in prevSnippet where the divergent byte starts. */
  prevHighlightOffset?: number | null;
  /** UTF-16 character index in currSnippet where the divergent byte starts. */
  currHighlightOffset?: number | null;
  /** Turn index of the baseline turn this turn was compared against (null for FIRST_TURN). */
  prevTurnIndex?: number | null;
  summary: string;
  wastedUsd: number;
  cacheHitRate: number;
  /** Tokens of the previous prompt that had to be read again instead of coming from cache. */
  wastedTokens?: number;
  /** Estimated prompt-eval time spent re-reading those tokens (local servers that report timings). */
  wastedMs?: number | null;
  /** True when a local server dropped its whole cache even though most of the prefix was unchanged. */
  fullReprocess?: boolean;
  /** False when the cloud model is not in the pricing table (costs shown as $0 are unknown, not free). */
  pricingKnown?: boolean;
  /**
   * Set when prevSnippet/currSnippet were removed: "privacy" under --no-store-body (excerpts are
   * never stored or sent), "pruned" after `kvdiff prune --bodies-only` cleared a body they came from.
   * Offsets, JSON path, summary, token counts and model stay.
   */
  excerptRedacted?: "privacy" | "pruned";
}

export interface TurnRecord {
  id: number;
  sessionId: string;
  turnIndex: number;
  timestampMs: number;
  provider: ProviderKind;
  endpoint: string;
  model: string;
  statusCode: number;
  latencyMs: number;
  healed: boolean;
  healChanges: string[];
  usage: TokenUsage;
  costUsd: number;
  diagnosis: CacheDiagnosis;
  rawRequestBody: string;
}

/** Lightweight turn representation returned to the UI and SSE stream (excludes rawRequestBody). */
export type TurnSummary = Omit<TurnRecord, "rawRequestBody">;

export interface SessionSummary {
  id: string;
  label: string;
  command: string | null;
  healed: boolean;
  createdAtMs: number;
  turnCount: number;
  avgCacheHitRate: number;
  /** Token-weighted cache hit rate across non-first turns with measured usage (SUM(read)/SUM(prompt)). */
  weightedCacheHitRate?: number;
  totalCostUsd: number;
  totalWastedUsd: number;
  totalWastedTokens: number;
  totalWastedMs: number;
  breakCount: number;
  cacheReadCostUsd?: number;
  cacheWriteCostUsd?: number;
  uncachedInputCostUsd?: number;
}

export interface ModelRates {
  inputPer1M: number;
  cacheReadPer1M: number;
  cacheWritePer1M: number;
  /** Optional 1-hour TTL cache write rate (Anthropic 2.0x base input). */
  cacheWrite1hPer1M?: number;
  outputPer1M: number;
}
