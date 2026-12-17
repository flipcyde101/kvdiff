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
  | "UNKNOWN";

export interface TokenUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalPromptTokens: number;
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
  totalCostUsd: number;
  totalWastedUsd: number;
  totalWastedTokens: number;
  totalWastedMs: number;
  breakCount: number;
}

export interface ModelRates {
  inputPer1M: number;
  cacheReadPer1M: number;
  cacheWritePer1M: number;
  outputPer1M: number;
}
