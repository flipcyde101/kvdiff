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
  | "COMPACTED"
  | "USAGE_UNAVAILABLE"
  | "UNKNOWN";

/**
 * Which usage counters the provider reported for a turn. A counter the provider's format implies
 * (OpenAI and Gemini have no separate cache-write count; Gemini omits a zero cached count) counts
 * as reported. Missing counters are never read as zero.
 */
export interface UsageCounters {
  /** Prompt size (input tokens, or llama.cpp prompt_n + cache_n). */
  prompt: boolean;
  /** Tokens served from cache. */
  cacheRead: boolean;
  /** Tokens written to cache (Anthropic cache_creation_input_tokens). */
  cacheWrite: boolean;
  /** Output (completion) tokens. */
  output: boolean;
}

export interface TokenUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalPromptTokens: number;
  /**
   * False when the response lacked the counters needed to measure the cache (prompt, cache read,
   * cache write), e.g. an OpenAI stream without include_usage or output-only usage.
   */
  usageAvailable?: boolean;
  /** Per-counter availability. Absent on usage recorded before kvdiff 0.2 (then all follow usageAvailable). */
  reported?: UsageCounters;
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
  /**
   * True when the provider's usage format has no cache-write counter (OpenAI without a write count,
   * Gemini), so writes are billed inside input. A rate card with a cache-write premium cannot be
   * applied exactly; the estimate is flagged CACHE_WRITE_UNREPORTED.
   */
  cacheWriteImplied?: boolean;
  /**
   * Gemini toolUsePromptTokenCount: prompt tokens of tool-use results, outside promptTokenCount and
   * not part of the cacheable request prefix. Billed as uncached input.
   */
  toolUsePromptTokens?: number;
}

/** Stable codes for assumptions a cost estimate had to make (see estimateCost). */
export type CostUncertaintyReason =
  /** Only one of the 5m / 1h buckets was reported; the other was taken as the rest of the total. */
  | "CACHE_WRITE_SPLIT_INFERRED"
  /** Both buckets were reported but add up to less than the total; the rest is billed at the request's TTL rate. */
  | "CACHE_WRITE_SPLIT_BELOW_TOTAL"
  /** The buckets add up to more than the reported total; the buckets are billed. */
  | "CACHE_WRITE_SPLIT_ABOVE_TOTAL"
  /** The reported prompt and the reconciled (billed) prompt fall in different prompt-length tiers; the billed one is used. */
  | "CONTEXT_TIER_INDETERMINATE"
  /** The model bills a cache-write premium but the usage reports no write count, so the premium is not included. */
  | "CACHE_WRITE_UNREPORTED";

/**
 * Whether a turn's request body is kept:
 * - stored: in SQLite (it can still fail to decode; see decode_failed).
 * - not_stored: privacy mode (--no-store-body); only kept in the proxy's memory for a while.
 * - pruned: cleared by `kvdiff prune --bodies-only`.
 * - decode_failed: a stored compressed body could not be decoded.
 * - missing: no body and no record of why (rows from older kvdiff versions).
 */
export type BodyStatus = "stored" | "not_stored" | "pruned" | "decode_failed" | "missing";

/**
 * Stable reason codes for a diagnosis made without the baseline's request body, so the break
 * location (byte offset, JSON path, excerpts) is unavailable:
 * - not_stored: privacy mode, and the body is not in the proxy's memory.
 * - evicted: privacy mode, dropped from the proxy's in-memory cache of recent bodies.
 * - restarted: privacy mode, recorded by an earlier kvdiff process (memory does not survive a restart).
 * - pruned: cleared by `kvdiff prune --bodies-only`.
 * - decode_failed: the stored compressed body could not be decoded.
 * - missing: no stored body, reason unknown (older databases).
 */
export type LocationUnavailableReason =
  | "not_stored"
  | "evicted"
  | "restarted"
  | "pruned"
  | "decode_failed"
  | "missing"
  /**
   * An OpenAI Responses continuation (previous_response_id): the provider keeps the history, so the
   * request carries only new input items and its history is not comparable byte by byte. Tool and
   * instruction changes are still located.
   */
  | "server_side_history";

/**
 * COMPACTED only: what the agent's context compaction replaced and what it cost to cache again.
 * One such miss per compaction is expected; repeated misses on the turns after it are not.
 */
export interface CompactionFacts {
  /** Conversation items (messages, Responses input items, Gemini contents) before, system messages excluded. */
  messagesBefore: number;
  messagesAfter: number;
  /** Items in front of the first rewritten one that were kept byte-identical. */
  keptMessages: number;
  /** Items of the previous request, from the first rewritten one on, that were replaced. */
  replacedMessages: number;
  /** Prompt tokens still read from cache this turn (tools, system prompt and any kept messages). */
  keptPrefixTokens: number;
  /** Prompt tokens processed again this turn (written to cache or uncached): the rewritten history. */
  rewrittenTokens: number;
  /** Dollars this one-time re-cache cost over reading the same tokens from cache; null when the price is unknown. */
  recacheUsd: number | null;
  /** Always true: a compaction rewrites history on purpose, so one miss is expected. */
  expected: true;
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
  /** Dollars re-paid on this miss; null when the turn's price or usage is unknown (never a stand-in 0). */
  wastedUsd: number | null;
  /** Share of the prompt read from cache; null when the counters needed to measure it were not reported. */
  cacheHitRate: number | null;
  /** Tokens of the previous prompt that had to be read again instead of coming from cache. */
  wastedTokens?: number;
  /** Estimated prompt-eval time spent re-reading those tokens (local servers that report timings). */
  wastedMs?: number | null;
  /** True when a local server dropped its whole cache even though most of the prefix was unchanged. */
  fullReprocess?: boolean;
  /** False when the cloud model is not in the pricing table (its costs are null: unknown, not free). */
  pricingKnown?: boolean;
  /**
   * Set when prevSnippet/currSnippet were removed: "privacy" under --no-store-body (excerpts are
   * never stored or sent), "pruned" after `kvdiff prune --bodies-only` cleared a body they came from.
   * Offsets, JSON path, summary, token counts and model stay.
   */
  excerptRedacted?: "privacy" | "pruned";
  /**
   * Set when the baseline's request body was not available, so no byte comparison was run: the
   * kind and token counts come from usage and timing only, and byteOffset/jsonPath are null.
   */
  locationUnavailable?: LocationUnavailableReason;
  /**
   * TTL_EXPIRED only: the expiry is likely but not certain, e.g. the previous prefix mixed 5m and
   * 1h breakpoints and only the shorter-lived part can have expired, or the prompts could not be
   * compared.
   */
  ttlUncertain?: boolean;
  /** Set on COMPACTED turns; see CompactionFacts. */
  compaction?: CompactionFacts;
  /**
   * FIRST_TURN only: earlier requests share this conversation's opening message but none is a
   * proven ancestor, so no comparison was made (rather than guessing the most recent one).
   */
  baselineUnreliable?: boolean;
}

/**
 * Whether a turn's dollar cost is known.
 * - priced: verified rate and complete usage counters.
 * - local: local inference (local-openai, local/ ollama/ vllm/ models), a real $0.
 * - unpriced: cloud model without a verified rate (cost unknown, not free).
 * - unmeasured: the provider did not report every counter needed to price the turn.
 * - legacy: recorded before kvdiff 0.2 and could not be repriced (its stored usage lacks the counters
 *   or its model is empty). Other pre-0.2 rows are repriced on open with the current dated table.
 * Only priced and local turns carry a cost; the others have costUsd null.
 */
export type CostStatus = "priced" | "local" | "unpriced" | "unmeasured" | "legacy";

/**
 * How a recorded generation ended according to the provider's own events, judged apart from the
 * HTTP transport (a stream can carry a provider error and still end cleanly over HTTP 200).
 * - complete: the provider's terminal event arrived and no error event did (Anthropic message_stop;
 *   OpenAI [DONE], a finish_reason, response.completed or response.incomplete; llama.cpp stop: true;
 *   Gemini finishReason or promptFeedback.blockReason). A non-streaming 2xx body without an error
 *   object is complete.
 * - provider_error: the stream or body carried a provider error (Anthropic `error` event, OpenAI
 *   `error` frame or response.failed, Gemini `error` chunk). Its usage can be partial.
 * - unterminated: the stream ended without the provider's terminal event.
 * Baseline selection must use complete turns only. Rows recorded before this field existed have no
 * stored status and read as complete.
 */
export type GenerationStatus = "complete" | "provider_error" | "unterminated";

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
  /** Estimated cost in USD; null when unavailable (see costStatus), never a stand-in 0. */
  costUsd: number | null;
  /** Set by the store on every turn it returns; derived from model, provider and usage when recording. */
  costStatus?: CostStatus;
  /**
   * Assumptions the known cost rests on (see CostUncertaintyReason), persisted with the turn.
   * Absent when the estimate needed none, or the cost is unknown.
   */
  costUncertainReasons?: CostUncertaintyReason[];
  diagnosis: CacheDiagnosis;
  /** See GenerationStatus. Written on every new turn (default complete); never a baseline unless complete. */
  generationStatus?: GenerationStatus;
  rawRequestBody: string;
  /**
   * When the request reached kvdiff (ms). Baselines are ordered by request start, so overlapping
   * requests are compared in the order they were sent. Absent on rows recorded before kvdiff 0.2.
   */
  requestStartedMs?: number;
  /** Provider response ID (OpenAI `resp_...`/`chatcmpl-...`, Anthropic `msg_...`, Gemini responseId). */
  responseId?: string | null;
  /**
   * Lifetime range of the cache prefix this request wrote or refreshed (see cacheTtlPolicy); null
   * for providers without time-based expiry. Absent on rows recorded before it was stored.
   */
  cacheTtl?: { minMs: number; maxMs: number } | null;
  /** Whether the request body is kept; see BodyStatus. Set by the store on every turn it returns. */
  bodyStatus?: BodyStatus;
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
  /** Mean per-turn hit rate over the hit-rate turns (see hitRateTurnCount); null when there are none. */
  avgCacheHitRate: number | null;
  /**
   * Token-weighted cache hit rate, SUM(cache read) / SUM(prompt), over the hit-rate turns; null when
   * there are none. Every warm-up (FIRST_TURN, including a helper conversation's first call) and every
   * turn without measured usage (USAGE_UNAVAILABLE) is left out.
   */
  weightedCacheHitRate: number | null;
  /** Turns the hit rates are computed from. */
  hitRateTurnCount: number;
  /** Spend over every turn, only when every turn has a known cost (priceCoverage 1); otherwise null. */
  totalCostUsd: number | null;
  /** Spend summed over the turns with a known cost (priced or local); null when there are none. */
  knownCostUsd: number | null;
  /** Turns with a known cost, local $0 turns included. */
  pricedTurnCount: number;
  /** Turns on local inference (a real $0). */
  localTurnCount: number;
  /** Turns whose cost is unknown: unpriced + unmeasured + legacy. */
  unpricedTurnCount: number;
  unpricedByReason: { unpriced: number; unmeasured: number; legacy: number };
  /** pricedTurnCount / turnCount; null for a session with no turns. */
  priceCoverage: number | null;
  /** Dollars re-paid on misses (compaction re-cache excluded), only when every loss has a known price; otherwise null. */
  totalWastedUsd: number | null;
  /** Dollars re-paid on misses whose price is known; null when no turn has a known figure. */
  knownWastedUsd: number | null;
  /** Turns that lost cached tokens but whose dollar loss is unknown (see totalWastedTokens). */
  unpricedWasteTurnCount: number;
  totalWastedTokens: number;
  totalWastedMs: number;
  /** Misses with something to fix; context compactions (COMPACTED) are counted in compactionCount instead. */
  breakCount: number;
  /** Turns diagnosed COMPACTED: the agent compacted its context, an expected one-time re-cache each. */
  compactionCount: number;
  /**
   * Dollars the compactions' one-time re-cache cost over cache reads; kept out of the loss to misses
   * (knownWastedUsd / totalWastedUsd). Null when a compaction's price is unknown; 0 with none.
   */
  compactionRecacheUsd: number | null;
  /** Prompt tokens cached again after compactions; kept out of totalWastedTokens. */
  compactionRecacheTokens: number;
  /** Cost components over the turns with a known cost; null when there are none. */
  cacheReadCostUsd: number | null;
  cacheWriteCostUsd: number | null;
  uncachedInputCostUsd: number | null;
}

export interface ModelRates {
  inputPer1M: number;
  cacheReadPer1M: number;
  cacheWritePer1M: number;
  /** Optional 1-hour TTL cache write rate (Anthropic 2.0x base input). */
  cacheWrite1hPer1M?: number;
  outputPer1M: number;
}
