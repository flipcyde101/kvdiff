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
   * Set on historical rows whose totalPromptTokens the migration rebuilt from the four counters
   * (the provider did not report it): kept so a later re-evaluation never prices it (M15).
   */
  totalPromptSynthesized?: true;
  /**
   * Billed prompt size when it exceeds the reported totalPromptTokens (contradictory write buckets),
   * stored with the usage so every hit rate uses the size the price used. See effectivePromptTokens().
   */
  effectivePromptTokens?: number;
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
  /**
   * Provider counters that contradict each other, with the value reported and the value used.
   * The counter they make unreliable is marked unreported, so the turn is not priced as exact.
   */
  conflicts?: UsageConflict[];
}

/**
 * A contradiction between provider counters (used: the value kept in the usage):
 * - CACHE_WRITE_ABOVE_PROMPT: an explicit cache-write count larger than the prompt left after
 *   cache reads (OpenAI); the writes are capped at that remainder and the cache-write counter is
 *   unreported, so the price and the cache measurement are unavailable.
 * - TOTAL_TOKENS_UNEXPLAINED: a total the reported categories do not add up to (Gemini); used is
 *   the sum of the categories, and the output counter is unreported, so the price is unavailable.
 * - CACHE_READ_ABOVE_PROMPT: a cache-read count larger than the whole prompt (Gemini, OpenAI,
 *   llama.cpp); the reads are capped at the prompt and the cache-read counter is unreported, so the
 *   price and the cache measurement are unavailable (Neon V05).
 */
export interface UsageConflict {
  code: "CACHE_WRITE_ABOVE_PROMPT" | "TOTAL_TOKENS_UNEXPLAINED" | "CACHE_READ_ABOVE_PROMPT";
  reported: number;
  used: number;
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
 * Why a compaction-shaped history change was not confirmed as an expected compaction:
 * - no_summary_marker: the first conversation item is not an agent's compaction summary (one text
 *   part opening with an agent's continuation wording, or a provider compaction item). A summary
 *   behind kept items or inside a multipart message is a later turn or a quotation, not a replacement.
 * - small_history: the previous request had too few conversation items to be compacted.
 * - few_replaced: less than half of the previous history (or fewer than 3 items) was replaced.
 * - too_many_new_items: more new items follow the replacement than a compaction produces.
 * - context_changed: what renders in front of the history differs: the tools, the system prompt, or
 *   a structured-output schema, legacy functions, web search options, a stored prompt, MCP servers
 *   or a context cache (the caller's section break says history).
 * - baseline_not_proven: the baseline is not the proven predecessor of this request in its conversation.
 * Unproven cache service of the kept part is not a gap: see CompactionFacts.prefixService.
 */
export type CompactionEvidenceGap =
  | "no_summary_marker"
  | "small_history"
  | "few_replaced"
  | "too_many_new_items"
  | "context_changed"
  | "baseline_not_proven";

/**
 * Why a request was not compared with the turn the store checked it against as a compaction:
 * - opener_sent_before: an earlier turn starts with this request's first message, so the request
 *   continues that conversation (a compaction's summary is new).
 * - not_compaction: against that turn the request is not structured like a compaction at all.
 * - evidence_incomplete: it is shaped like one, but a structural check failed (see evidenceGaps).
 * - not_judged: it could not be judged: the candidate's request body, this turn's measured usage or a
 *   diagnosis to judge it with was not available.
 */
export type CompactionRejectionReason = "opener_sent_before" | "not_compaction" | "evidence_incomplete" | "not_judged";

/**
 * A compaction candidate the store did not use for this turn. A note only: the turn keeps its own
 * comparison and accounting.
 */
export interface CompactionCandidateRejection {
  /** The earlier turn this request was checked as a compaction of. */
  candidateTurnIndex: number;
  /**
   * How that turn was found: "predecessor" (the same conversation identity, one chain), or
   * "unproven" (nothing identifies the conversation, so it could have been a note at most).
   */
  link: "predecessor" | "unproven";
  reason: CompactionRejectionReason;
  /** With evidence_incomplete: the evidence the diagnosis against that turn found missing. */
  evidenceGaps?: CompactionEvidenceGap[];
}

/**
 * What a context compaction replaced and what it cost to process again (uncachedTokens, newContentTokens,
 * attribution and confidence are absent on rows recorded before kvdiff 0.2.0). On a COMPACTED turn the
 * evidence is confirmed (`confidence: "confirmed"`, `expected: true`) and the turn is kept out of
 * breaks and losses. Another kind can carry `confidence: "possible"` facts as a note: the history
 * is shaped like a compaction but the evidence is incomplete (see evidenceGaps and prefixService).
 * kvdiff counts no miss on a compaction (owner decision for 0.2.0). With no gaps, or only
 * baseline_not_proven, the structure is an agent's own compaction that is not confirmed: a possible
 * compaction. Nothing is counted for it, for the kept part, the summary and what follows alike, and
 * its loss is not measured (kind NONE, wastedTokens 0, wastedUsd null), within the ordinary hit
 * margin too: a possible compaction's loss is never a measured zero (owner decision, Astra B10-03).
 * With a structural gap the history is only shaped like a
 * compaction, nothing shows it is one, and the turn keeps ordinary miss accounting with the facts as
 * a note. Read wastedUsd, not the facts, to tell a measured zero from an unknown loss.
 * With predecessorTurnIndex set the turn was not compared with that turn at all: it is only a
 * possible predecessor (no conversation identity links them, or their histories under one identity
 * do not form one chain: B8-05), so the facts are a note, nothing is
 * counted, and on a turn with no other comparison (FIRST_TURN) the loss is unmeasured (wastedUsd null).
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
  /** Observed: prompt tokens not read from cache this turn (written to cache or plain input). */
  uncachedTokens?: number;
  /**
   * Observed: of uncachedTokens, those the provider reported as written to the cache. Absent when
   * the provider has no cache-write count (OpenAI, Gemini) or did not report it.
   */
  cacheWriteTokens?: number;
  /**
   * What the provider's token counts show about the part in front of the rewrite (tools, system
   * prompt, kept items); absent on rows recorded before this field existed.
   * - served: the kept part's token bound from its bytes is known and above 0, the baseline reported
   *   prompt tokens, the cache reads reach the smaller of the two (Neon S04), and that bound and the
   *   new items' bytes together can hold the measured prompt (Astra R04). That last check is left
   *   out when the new items carry content their bytes do not bound (media, a file reference,
   *   encrypted reasoning: CompactionShape.opaqueNewContent), since their size cannot contradict the
   *   counts (Astra B10-06).
   * - unknown: that cannot be shown from the counts, nothing kept included. Never a reason to count
   *   a loss, and never a confirmation.
   */
  prefixService?: "served" | "unknown";
  /**
   * The tokens processed without a cache read on a confirmed compaction: all of uncachedTokens (the
   * kept prefix was fully served, so nothing else was missed). The compaction's own re-cache when
   * the summary is the only new item; with attribution "upper_bound" it also holds the request that
   * follows the summary. Earlier 0.2 development rows hold a byte-share estimate here, with
   * newContentTokens and attribution "estimated".
   */
  rewrittenTokens: number;
  /** Development rows only: the rest of uncachedTokens under the old byte-share split. */
  newContentTokens?: number;
  /**
   * How far rewrittenTokens and recacheUsd are the compaction's own:
   * - absent: exactly (the summary is the only new item).
   * - "upper_bound": new items follow the summary (the next request, restored files). The provider
   *   reports one count for all of them, so the figures bound the compaction's share from above.
   * - "estimated": development rows only, a byte-share estimate.
   */
  attribution?: "estimated" | "upper_bound";
  /**
   * Counterfactual: dollars processing rewrittenTokens cost over reading the same tokens from
   * cache (an upper bound of the compaction's share with attribution "upper_bound"); null when the
   * price is unknown or the compaction is only possible.
   */
  recacheUsd: number | null;
  /** "confirmed" on COMPACTED turns; "possible" when the evidence is incomplete (see evidenceGaps). */
  confidence?: "confirmed" | "possible";
  /** Set when confidence is "possible": the evidence that is missing. */
  evidenceGaps?: CompactionEvidenceGap[];
  /**
   * Set only on a note about a possible predecessor (evidenceGaps is ["baseline_not_proven"]): the
   * turn this request may be a compaction of, whose link to it could not be proved, because no
   * conversation identity links the two requests or because their histories do not form one chain
   * under the same identity (Astra B8-05). The request was not compared with it (see
   * CacheDiagnosis.prevTurnIndex for the comparison, if any), messagesBefore and replacedMessages
   * describe that turn, and prefixService is absent.
   */
  predecessorTurnIndex?: number;
  /** True only for a confirmed compaction: its one miss is expected and not counted as a break or loss. */
  expected: boolean;
}

/**
 * How the store's baseline selection relates a baseline to the request it is compared with. Set on
 * the TurnRecord the store hands to the diagnosis builder; never stored.
 * - ancestor: the baseline's history is a proven prefix of this request (or it is the explicit
 *   Responses parent).
 * - predecessor: the newest turn with the same system prompt and the same conversation identity (a
 *   recognized session, see identifiesConversation), and the recent turns with that system prompt
 *   form one chain: continuity, not ancestry (how a compaction is compared).
 * - edited: inferred edit; the baseline shares leading messages but is not a prefix. A separate
 *   branch from the same opener would look the same.
 * - unproven: nothing proves the relation (rows without history proofs, a sole divergent
 *   candidate, interleaved conversations sharing a system prompt, a possible predecessor linked by
 *   a cache-routing key or by the system prompt alone).
 */
export type BaselineRelation = "ancestor" | "predecessor" | "edited" | "unproven";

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
   * Set on excerpts an older build saved without recording the baseline they were cut from: any
   * earlier body of the session may be their source, so pruning any of them clears these excerpts.
   */
  excerptProvenance?: "unverified";
  /**
   * Set when an older build's usage for this turn could not be read: the turn became
   * USAGE_UNAVAILABLE, and these keep what that build had diagnosed, for reference only.
   */
  quarantinedKind?: string;
  quarantinedSummary?: string;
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
  /** Set when the store checked this request as a compaction of an earlier turn and did not use it. */
  compactionCandidateRejected?: CompactionCandidateRejection;
  /**
   * FIRST_TURN only: earlier requests share this conversation's opening message but none is a
   * proven ancestor, so no comparison was made (rather than guessing the most recent one).
   */
  baselineUnreliable?: boolean;
  /** With baselineUnreliable: the bounded ancestor search stopped with earlier candidates unread. */
  baselineSearchTruncated?: true;
  /**
   * The baseline is not a proven ancestor (see BaselineRelation: edited, predecessor or unproven), so
   * the byte-level cause is inferred: a separate branch of the conversation would look the same.
   * The miss is still counted.
   */
  baselineInferred?: boolean;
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
 * stored status and read as complete on a 2xx response, otherwise as provider_error.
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
  /** Set only on a baseline returned by the store's baseline selection; see BaselineRelation. */
  baselineRelation?: BaselineRelation;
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
  /**
   * Turns whose loss to misses cannot be measured: the unpriced misses above plus failed, cut-off or
   * unmeasured generations and responses without usage (compactions excluded). Above 0,
   * totalWastedUsd is null. Absent on summaries built before this field existed.
   */
  wasteUnknownTurnCount?: number;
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
  /** Prompt tokens processed again after compactions (not read from cache); kept out of totalWastedTokens. */
  compactionRecacheTokens: number;
  /**
   * How many of the compactions report an upper bound of their own re-cache (a request follows the
   * summary; see CompactionFacts.attribution). Above 0, compactionRecacheUsd and
   * compactionRecacheTokens are upper bounds too. Absent on summaries built before this field existed.
   */
  compactionRecacheUpperBoundCount?: number;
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
