import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type {
  BaselineRelation,
  BodyStatus,
  CacheDiagnosis,
  CompactionCandidateRejection,
  CompactionEvidenceGap,
  CompactionFacts,
  CompactionRejectionReason,
  CostStatus,
  CostUncertaintyReason,
  GenerationStatus,
  ProviderKind,
  SessionSummary,
  TokenUsage,
  TurnRecord,
  TurnSummary,
} from "./types.js";
import {
  compareHistory,
  encodeHistory,
  extractConversationFingerprint,
  FINGERPRINT_VERSION,
  identifiesConversation,
  promptCacheKeyId,
  type ConversationFingerprint,
} from "./diff/thread.js";
import { costStatusFor, estimateCost, isCostAvailable, lookupModelPricingInfo } from "./pricing.js";
import { cacheMeasured, effectivePromptTokens } from "./usage.js";
import { cacheTtlMs, cacheTtlPolicy, diagnoseCacheBreak, healthyHit, recheckConfirmedCompaction, type CompactionRecheck } from "./diff/diagnose.js";

const GZIP_MIN_BYTES = 256;
/** A diagnosis that still carries a prompt excerpt. */
const HAS_EXCERPT = `(COALESCE(json_extract(diagnosis_json, '$.prevSnippet'), '') != ''
  OR COALESCE(json_extract(diagnosis_json, '$.currSnippet'), '') != '')`;
/** The diagnosis with its excerpts cleared and marked pruned (an earlier reason is kept). */
const EXCERPTS_PRUNED = `json_set(diagnosis_json,
  '$.prevSnippet', '', '$.currSnippet', '',
  '$.prevHighlightOffset', json('null'), '$.currHighlightOffset', json('null'),
  '$.excerptRedacted', COALESCE(json_extract(diagnosis_json, '$.excerptRedacted'), 'pruned'))`;

/**
 * A diagnosis an older build wrote with excerpts but no baseline reference (missing or JSON null):
 * the body its earlier excerpt was cut from is unknown, so any other turn of the session may be it.
 * The JSON marker is what readers see; the indexed excerpt_unverified column is what the store
 * queries (D06).
 */
const EXCERPT_UNVERIFIED_JSON = `json_extract(diagnosis_json, '$.excerptProvenance') = 'unverified'`;
/** A row's body is not stored (privacy mode, pruned, or never had one). Matches idx_turns_no_body. */
const NO_BODY = (t: string) => `(length(${t}.raw_request_body) = 0 AND COALESCE(length(${t}.raw_request_body_gz), 0) = 0)`;
/** The diagnosis recorded no baseline turn (missing or JSON null). */
const NO_BASELINE = `COALESCE(json_type(turns.diagnosis_json, '$.prevTurnIndex'), 'null') = 'null'`;

/** Rows per transaction in open-time migrations, so memory stays bounded on large databases. */
const MIGRATION_BATCH = 256;
/** How long a write waits for another connection's lock (PRAGMA busy_timeout). */
const BUSY_TIMEOUT_MS = 5_000;
/**
 * The same wait while the database is opened: another process may be migrating it, and its schema
 * step is one transaction over every row of a 0.1.x database (N13).
 */
const OPEN_BUSY_TIMEOUT_MS = 60_000;
/** Candidates sharing an opener read per page when looking for an ancestor (newest first). */
const ANCESTRY_CANDIDATES = 64;
/** Pages read before the search is reported as truncated (no reliable comparison). */
const ANCESTRY_MAX_PAGES = 32;
/**
 * Schema version this build writes (PRAGMA user_version): 12, the kvdiff 0.2.0 schema. The released
 * builds (0.1.0 to 0.1.2) never set it (0). Versions 1 to 11 were written only by unreleased 0.2
 * development builds (9: key provenance from the heal record and uncompared first turns with an
 * unknown loss, eighth review B8-03, R10; 10: no compaction loss, see retiredCompactionLoss; 11: raw
 * client keys hashed whatever their spelling, Neon T01, and the tenth-round accounting fixes; 12:
 * fingerprint version 8, the eleventh-round conversation identity fixes, Neon U01 and U14, Astra
 * B11-03), so there is no per-version upgrade chain: a database below 10 has every derived
 * field (fingerprints, hashed conversation keys and history hashes, prices, losses, hit rates, legacy
 * compaction downgrades, quarantine, excerpt provenance) recomputed once from its stored bodies, usage and diagnoses, by
 * the same passes a 0.1.x database gets. Those passes are a fixed point over their own output, so a
 * development build's settled rows (including what an earlier migration already transformed) end
 * up exactly as a 0.1.x upgrade leaves them. Databases at 10 and 11 keep their settled bodyless rows
 * (see migrateSchema), and one at 11 keeps its cost pass too.
 */
const SCHEMA_VERSION = 12;
/** A row that still holds its request body (plain or compressed). */
const HAS_STORED_BODY = "(length(raw_request_body) > 0 OR COALESCE(length(raw_request_body_gz), 0) > 0)";
/**
 * A Responses row whose fingerprint predates the server-conversation partition (version 7) and whose
 * body is gone, so it cannot be recomputed: its key cannot tell a `conversation` from a stateless
 * request, so it is no evidence that another request shares its conversation (Astra B12-02).
 */
const AMBIGUOUS_CONVERSATION = `(provider IN ('openai', 'local-openai') AND endpoint LIKE '%responses%'
  AND fp_version IS NOT NULL AND fp_version < 7 AND NOT ${HAS_STORED_BODY})`;
/**
 * Cost and measurement semantics a row was written with (cost_version), versioned apart from the
 * fingerprint: the current dated rate table, failed generations unmeasured, losses only with token
 * evidence, compactions only under the strict rule. NULL: written by an older build (any 0.1.x or
 * earlier 0.2 build, also into a migrated database), so re-evaluated once on the next open.
 */
const COST_VERSION = 1;
/** A turn's request start; older rows only have their completion time. Matches the expression indexes. */
const STARTED = "COALESCE(request_started_ms, timestamp_ms)";
const GENERATION_STATUSES: ReadonlySet<string> = new Set<GenerationStatus>(["complete", "provider_error", "unterminated"]);
const MAX_DECOMPRESSED_BODY_BYTES = 32 * 1024 * 1024;

interface RawTurnSummaryRow {
  id: number;
  session_id: string;
  turn_index: number;
  timestamp_ms: number;
  provider: string;
  endpoint: string;
  model: string;
  status_code: number;
  latency_ms: number;
  healed: number;
  heal_changes_json: string;
  usage_json: string;
  cost_usd: number;
  /** NULL only for a row written by an older kvdiff after this database was migrated: legacy. */
  cost_status: string | null;
  diagnosis_json: string;
  /** NULL on rows recorded before request-start tracking. */
  request_started_ms?: number | null;
  response_id?: string | null;
  /** NULL on rows recorded before body status was tracked. */
  body_status?: string | null;
  cache_ttl_min_ms?: number | null;
  cache_ttl_max_ms?: number | null;
  /** 1 when a plain or compressed body is stored. */
  has_body?: number | null;
  /** NULL for rows recorded before generation status existed (read as complete). */
  generation_status?: string | null;
  /** JSON array of CostUncertaintyReason; NULL when the cost needed no assumption. */
  cost_uncertain?: string | null;
}

interface RawTurnRow extends RawTurnSummaryRow {
  raw_request_body: string;
  raw_request_body_gz?: Uint8Array | null;
}

/**
 * Hit-rate turns: every turn except warm-ups (any FIRST_TURN, not only session turn 1, so a cold
 * helper conversation does not count as a miss) and turns without measured usage.
 */
/** Turn columns every hydrated TurnSummary needs (no request body). */
const TURN_COLUMNS = `id, session_id, turn_index, timestamp_ms, provider, endpoint, model,
        status_code, latency_ms, healed, heal_changes_json, usage_json,
        cost_usd, cost_status, diagnosis_json, request_started_ms, response_id, body_status,
        cache_ttl_min_ms, cache_ttl_max_ms, generation_status, cost_uncertain,
        (length(raw_request_body) > 0 OR COALESCE(length(raw_request_body_gz), 0) > 0) AS has_body`;

/**
 * A turn's generation status; a row without one (older builds) is complete only when its HTTP status
 * was 2xx, else a provider error (N04). Must match generationStatusOf().
 */
const GENERATION_STATUS = (t: string) =>
  `COALESCE(${t}.generation_status, CASE WHEN ${t}.status_code >= 200 AND ${t}.status_code < 300 THEN 'complete' ELSE 'provider_error' END)`;
/**
 * Only a generation the provider completed is a measurement: a provider_error or unterminated
 * stream carries preliminary counters. Must match foldTurn().
 */
const GENERATION_COMPLETE = `${GENERATION_STATUS("t")} = 'complete'`;
/** A hit rate needs a prompt: a zero-token denominator is no rate at all. */
/** The effective (billed) prompt size the hit rates use; must match effectivePromptTokens(). */
const EFFECTIVE_PROMPT = "COALESCE(json_extract(t.usage_json, '$.effectivePromptTokens'), json_extract(t.usage_json, '$.totalPromptTokens'), 0)";
const PROMPT_MEASURED = `${EFFECTIVE_PROMPT} > 0`;
// A turn with no rate (cacheHitRate null: not a measurement, or counters this build rejects) is not
// one, whatever its break kind; the NOT NULL column holds 0 for it (Neon V08). Must match foldTurn().
const HIT_RATE_TURN = `(t.break_kind NOT IN ('FIRST_TURN', 'USAGE_UNAVAILABLE') AND ${GENERATION_COMPLETE} AND ${PROMPT_MEASURED}
  AND json_extract(t.diagnosis_json, '$.cacheHitRate') IS NOT NULL)`;
/**
 * Break turns: misses with something to fix. A context compaction (COMPACTED) rewrites history on
 * purpose, so it is counted separately (compaction_count) and never as a break; it stays a hit-rate turn.
 */
const BREAK_TURN = `(t.break_kind NOT IN ('NONE', 'FIRST_TURN', 'USAGE_UNAVAILABLE', 'COMPACTED') AND ${GENERATION_COMPLETE})`;

/**
 * A turn's cost status; rows from before cost status existed are legacy, and a generation the provider
 * did not complete is unmeasured whatever an older build stored (local inference stays a real $0).
 * NULL for the empty LEFT JOIN row. Must match costStatusOf().
 */
const COST_STATUS = `(CASE WHEN t.id IS NULL THEN NULL
  WHEN ${GENERATION_STATUS("t")} != 'complete' AND COALESCE(t.cost_status, 'legacy') != 'local' THEN 'unmeasured'
  ELSE COALESCE(t.cost_status, 'legacy') END)`;
const COST_KNOWN = `${COST_STATUS} IN ('priced', 'local')`;
const WASTED_TOKENS = "COALESCE(json_extract(t.diagnosis_json, '$.wastedTokens'), 0)";
/**
 * A recorded zero loss: the diagnosis says, explicitly, zero tokens and zero dollars were lost. A
 * missing wastedTokens (older diagnoses) is not evidence of no loss.
 */
const ZERO_LOSS = `(CASE WHEN json_type(t.diagnosis_json, '$.wastedTokens') IN ('integer', 'real')
  AND json_extract(t.diagnosis_json, '$.wastedTokens') = 0 AND json_extract(t.diagnosis_json, '$.wastedUsd') = 0 THEN 1 ELSE 0 END)`;
/**
 * The turn's wasted dollars are known: the generation completed (an incomplete one carries
 * preliminary counters, so its loss is unknown, a zero included: N16), the diagnosis has a figure,
 * and either the turn is priced or it recorded a zero loss (a real $0 at any price). Must match
 * wastedUsdKnown() below.
 */
// Both are CASE expressions so they are never SQL NULL: a NULL here would fail both WHEN WASTE_KNOWN
// and WHEN NOT WASTE_KNOWN and drop the row from the known and the unknown counts alike (R06).
const WASTE_KNOWN = `(CASE WHEN ${GENERATION_COMPLETE} AND json_extract(t.diagnosis_json, '$.wastedUsd') IS NOT NULL
  AND (COALESCE(${COST_KNOWN}, 0) OR ${ZERO_LOSS} = 1) THEN 1 ELSE 0 END)`;

/** A counted context compaction: only a generation the provider completed confirms one (N16). */
const COMPACTION_TURN = `(t.break_kind = 'COMPACTED' AND ${GENERATION_COMPLETE})`;
/**
 * A loss to a miss: every turn but a counted context compaction, whose one-time re-cache is expected
 * and reported apart (compaction_recache_*), never as wasted spend. A compaction diagnosed on an
 * incomplete generation is not one: its loss is unknown, like any incomplete turn's. Never SQL NULL
 * for a turn row. Must match foldTurn().
 */
const LOSS_TURN = `(NOT ${COMPACTION_TURN})`;
/**
 * The compaction's re-cache figures bound its own share from above (a request follows the summary;
 * see CompactionFacts.attribution). Never SQL NULL. Must match foldTurn().
 */
const RECACHE_UPPER_BOUND = "COALESCE(json_extract(t.diagnosis_json, '$.compaction.attribution'), '') = 'upper_bound'";

/** Per-session aggregates over the joined `turns t`, shared by getSessionSummary and listSessions. */
const TURN_AGGREGATE_COLUMNS = `
          COUNT(t.id) AS turn_count,
          SUM(CASE WHEN ${HIT_RATE_TURN} THEN 1 ELSE 0 END) AS hit_rate_turn_count,
          AVG(CASE WHEN ${HIT_RATE_TURN} THEN t.cache_hit_rate END) AS avg_cache_hit_rate,
          SUM(CASE WHEN ${HIT_RATE_TURN} THEN COALESCE(json_extract(t.usage_json, '$.cacheReadTokens'), 0) ELSE 0 END) AS weighted_cache_read_tokens,
          SUM(CASE WHEN ${HIT_RATE_TURN} THEN ${EFFECTIVE_PROMPT} ELSE 0 END) AS weighted_total_prompt_tokens,
          SUM(CASE WHEN ${COST_KNOWN} THEN 1 ELSE 0 END) AS priced_turn_count,
          SUM(CASE WHEN ${COST_STATUS} = 'local' THEN 1 ELSE 0 END) AS local_turn_count,
          SUM(CASE WHEN ${COST_STATUS} = 'unpriced' THEN 1 ELSE 0 END) AS unpriced_rate_turn_count,
          SUM(CASE WHEN ${COST_STATUS} = 'unmeasured' THEN 1 ELSE 0 END) AS unmeasured_turn_count,
          SUM(CASE WHEN ${COST_STATUS} = 'legacy' THEN 1 ELSE 0 END) AS legacy_turn_count,
          SUM(CASE WHEN t.break_kind = 'COMPACTED' AND ${GENERATION_COMPLETE} THEN 1 ELSE 0 END) AS compaction_count,
          SUM(CASE WHEN ${COST_KNOWN} THEN t.cost_usd END) AS known_cost_usd,
          SUM(CASE WHEN ${COST_KNOWN} THEN t.cache_read_cost_usd END) AS cache_read_cost_usd,
          SUM(CASE WHEN ${COST_KNOWN} THEN t.cache_write_cost_usd END) AS cache_write_cost_usd,
          SUM(CASE WHEN ${COST_KNOWN} THEN t.uncached_input_cost_usd END) AS uncached_input_cost_usd,
          SUM(CASE WHEN ${LOSS_TURN} AND ${WASTE_KNOWN} THEN t.wasted_usd END) AS known_wasted_usd,
          SUM(CASE WHEN t.id IS NOT NULL AND ${LOSS_TURN} AND NOT ${WASTE_KNOWN} THEN 1 ELSE 0 END) AS waste_unknown_turn_count,
          SUM(CASE WHEN t.id IS NOT NULL AND ${LOSS_TURN} AND NOT ${WASTE_KNOWN} AND ${WASTED_TOKENS} > 0 AND ${GENERATION_COMPLETE} THEN 1 ELSE 0 END) AS unpriced_waste_turn_count,
          SUM(CASE WHEN ${LOSS_TURN} AND ${GENERATION_COMPLETE} THEN ${WASTED_TOKENS} ELSE 0 END) AS total_wasted_tokens,
          SUM(CASE WHEN ${LOSS_TURN} AND ${GENERATION_COMPLETE} THEN COALESCE(json_extract(t.diagnosis_json, '$.wastedMs'), 0) ELSE 0 END) AS total_wasted_ms,
          SUM(CASE WHEN ${COMPACTION_TURN} AND ${WASTE_KNOWN} THEN t.wasted_usd END) AS compaction_recache_usd,
          SUM(CASE WHEN ${COMPACTION_TURN} AND NOT ${WASTE_KNOWN} THEN 1 ELSE 0 END) AS compaction_recache_unknown_count,
          SUM(CASE WHEN ${COMPACTION_TURN} THEN ${WASTED_TOKENS} ELSE 0 END) AS compaction_recache_tokens,
          SUM(CASE WHEN ${COMPACTION_TURN} AND ${RECACHE_UPPER_BOUND} THEN 1 ELSE 0 END) AS compaction_recache_bound_count`;

interface RawSessionAggRow {
  id: string;
  label: string;
  command: string | null;
  healed: number;
  created_at_ms: number;
  turn_count: number;
  hit_rate_turn_count: number | null;
  avg_cache_hit_rate: number | null;
  weighted_cache_read_tokens: number | null;
  weighted_total_prompt_tokens: number | null;
  priced_turn_count: number | null;
  local_turn_count: number | null;
  unpriced_rate_turn_count: number | null;
  unmeasured_turn_count: number | null;
  legacy_turn_count: number | null;
  known_cost_usd: number | null;
  known_wasted_usd: number | null;
  waste_unknown_turn_count: number | null;
  unpriced_waste_turn_count: number | null;
  total_wasted_tokens: number | null;
  total_wasted_ms: number | null;
  break_count: number | null;
  compaction_count: number | null;
  compaction_recache_usd: number | null;
  compaction_recache_unknown_count: number | null;
  compaction_recache_tokens: number | null;
  compaction_recache_bound_count: number | null;
  cache_read_cost_usd: number | null;
  cache_write_cost_usd: number | null;
  uncached_input_cost_usd: number | null;
}

/**
 * A turn to record. The store prices it: cost, cost status and uncertainty flags all come from one
 * estimate at the request start, so the proxy, the store and `report` agree. `costUsd` is only an
 * override for synthetic data (tests); live recording and the demo leave it unset.
 */
/**
 * Why a possible predecessor is not a proven one (B8-05): no conversation identity links the
 * requests (a cache-routing key, a system prompt or nothing), or they share one but the recent
 * requests with this system prompt do not form one chain.
 */
type UnprovenPredecessor = "no_identity" | "divergent";

export type NewTurn = Omit<TurnRecord, "id" | "costUsd" | "costStatus" | "costUncertainReasons"> & {
  costUsd?: number | null;
};

export interface PruneSessionsResult {
  dryRun: boolean;
  sessionsDeleted: number;
  turnsDeleted: number;
  /** Sessions deleted (or, in a dry run, that would be deleted), oldest activity first. */
  sessions: Array<{ sessionId: string; turnCount: number; lastActivityMs: number }>;
}

export interface PruneBodiesResult {
  dryRun: boolean;
  bodiesCleared: number;
  /**
   * Turns whose diagnosis excerpts (prevSnippet/currSnippet) were (or would be) cleared because a
   * body they were cut from is no longer stored: the turn's own body or its baseline turn's body.
   */
  excerptsCleared: number;
  /** Turns whose stored body was (or, in a dry run, would be) cleared, grouped by session. */
  sessions: Array<{ sessionId: string; turnIndexes: number[] }>;
  /**
   * Turns whose excerpts were (or would be) cleared, grouped by session: the turns whose body is
   * cleared and the turns diagnosed against one of them. Nothing else is touched.
   */
  excerptTurns: Array<{ sessionId: string; turnIndexes: number[] }>;
}

/** A session's aggregate row plus what is needed to extend it one turn at a time. */
interface LiveAggregate {
  row: RawSessionAggRow;
  /** SUM of cache_hit_rate over hit-rate turns (avg_cache_hit_rate = hitRateSum / hit_rate_turn_count). */
  hitRateSum: number;
  /** Highest turn id folded in. */
  lastId: number;
}

/** The stored values of one turn that the session aggregate reads. */
interface FoldedTurn {
  kind: string;
  /** Null when the turn has no hit rate (see HIT_RATE_TURN). */
  cacheHitRate: number | null;
  cacheReadTokens: number;
  totalPromptTokens: number;
  costStatus: CostStatus;
  /** The provider completed the generation (see GENERATION_COMPLETE). */
  complete: boolean;
  costUsd: number;
  cacheReadCostUsd: number;
  cacheWriteCostUsd: number;
  uncachedInputCostUsd: number;
  wastedUsd: number | null;
  /** The diagnosis's wastedTokens; null when it recorded none (not evidence of a zero loss). */
  wastedTokens: number | null;
  wastedMs: number;
  /** A compaction whose re-cache figures are an upper bound (see RECACHE_UPPER_BOUND). */
  recacheUpperBound: boolean;
}

const addNullable = (a: number | null, b: number): number => (a ?? 0) + b;

/** Apply one turn to an aggregate; each line matches a column of TURN_AGGREGATE_COLUMNS or getSessionSummary. */
function foldTurn(agg: LiveAggregate, t: FoldedTurn): void {
  const r = agg.row;
  const hitRate =
    t.kind !== "FIRST_TURN" && t.kind !== "USAGE_UNAVAILABLE" && t.complete && t.totalPromptTokens > 0 && t.cacheHitRate !== null;
  const breakTurn = t.complete && !["NONE", "FIRST_TURN", "USAGE_UNAVAILABLE", "COMPACTED"].includes(t.kind);
  const costKnown = t.costStatus === "priced" || t.costStatus === "local";
  const wasteKnown = t.complete && t.wastedUsd !== null && (costKnown || (t.wastedTokens === 0 && t.wastedUsd === 0));
  const wastedTokens = t.wastedTokens ?? 0;
  r.turn_count = Number(r.turn_count ?? 0) + 1;
  if (hitRate) {
    r.hit_rate_turn_count = Number(r.hit_rate_turn_count ?? 0) + 1;
    agg.hitRateSum += t.cacheHitRate!;
    r.avg_cache_hit_rate = agg.hitRateSum / r.hit_rate_turn_count;
    r.weighted_cache_read_tokens = Number(r.weighted_cache_read_tokens ?? 0) + t.cacheReadTokens;
    r.weighted_total_prompt_tokens = Number(r.weighted_total_prompt_tokens ?? 0) + t.totalPromptTokens;
  }
  if (costKnown) {
    r.priced_turn_count = Number(r.priced_turn_count ?? 0) + 1;
    r.known_cost_usd = addNullable(r.known_cost_usd, t.costUsd);
    r.cache_read_cost_usd = addNullable(r.cache_read_cost_usd, t.cacheReadCostUsd);
    r.cache_write_cost_usd = addNullable(r.cache_write_cost_usd, t.cacheWriteCostUsd);
    r.uncached_input_cost_usd = addNullable(r.uncached_input_cost_usd, t.uncachedInputCostUsd);
  }
  if (t.costStatus === "local") r.local_turn_count = Number(r.local_turn_count ?? 0) + 1;
  if (t.costStatus === "unpriced") r.unpriced_rate_turn_count = Number(r.unpriced_rate_turn_count ?? 0) + 1;
  if (t.costStatus === "unmeasured") r.unmeasured_turn_count = Number(r.unmeasured_turn_count ?? 0) + 1;
  if (t.costStatus === "legacy") r.legacy_turn_count = Number(r.legacy_turn_count ?? 0) + 1;
  if (t.kind === "COMPACTED" && t.complete) {
    // An expected one-time re-cache, reported apart from the loss to misses.
    r.compaction_count = Number(r.compaction_count ?? 0) + 1;
    r.compaction_recache_tokens = Number(r.compaction_recache_tokens ?? 0) + wastedTokens;
    if (t.recacheUpperBound) r.compaction_recache_bound_count = Number(r.compaction_recache_bound_count ?? 0) + 1;
    if (wasteKnown) r.compaction_recache_usd = addNullable(r.compaction_recache_usd, t.wastedUsd ?? 0);
    else r.compaction_recache_unknown_count = Number(r.compaction_recache_unknown_count ?? 0) + 1;
  } else {
    if (wasteKnown) {
      r.known_wasted_usd = addNullable(r.known_wasted_usd, t.wastedUsd ?? 0);
    } else {
      r.waste_unknown_turn_count = Number(r.waste_unknown_turn_count ?? 0) + 1;
      if (wastedTokens > 0 && t.complete) r.unpriced_waste_turn_count = Number(r.unpriced_waste_turn_count ?? 0) + 1;
    }
    if (t.complete) {
      r.total_wasted_tokens = Number(r.total_wasted_tokens ?? 0) + wastedTokens;
      r.total_wasted_ms = Number(r.total_wasted_ms ?? 0) + t.wastedMs;
    }
  }
  if (breakTurn) r.break_count = Number(r.break_count ?? 0) + 1;
}

/** The diagnosis stored in place of one an older build saved as unreadable JSON. */
const UNREADABLE_DIAGNOSIS = {
  kind: "UNKNOWN",
  byteOffset: null,
  jsonPath: null,
  prevSnippet: "",
  currSnippet: "",
  summary: "The diagnosis an earlier kvdiff build stored for this turn could not be read, so the turn has no diagnosis and its loss is unknown.",
  wastedUsd: null,
  cacheHitRate: null,
};

/** A row the open-time cost pass re-evaluates (no bodies). */
interface RepriceRow {
  id: number;
  session_id: string;
  turn_index: number;
  status_code: number;
  provider: string;
  model: string;
  usage_json: string;
  diagnosis_json: string;
  timestamp_ms: number;
  request_started_ms: number | null;
  generation_status: string | null;
  cost_status: string | null;
  cache_ttl_max_ms: number | null;
  first_user_hash: string | null;
  explicit_key: string | null;
  previous_response_id: string | null;
}

/** The summary of a request whose opener an earlier request already sent (Astra B9-02, Neon T04). */
const OPENER_SEEN_SUMMARY =
  "No reliable comparison: an earlier request in this session opened with this request's first message, so " +
  "this is no first turn, and no earlier request is a proven parent of it, so its loss is unmeasured.";

/** A continuation of a response no successful recorded turn produced (U08, live and historical). */
const PARENT_MISSING_SUMMARY =
  "No reliable comparison: this request continues an earlier response (previous_response_id) that no " +
  "successful recorded turn of this session produced (it predates kvdiff, failed or was not recorded), so " +
  "its cache use is not compared and no loss is counted: a loss, if there was one, is unmeasured.";

/** A historical continuation whose recorded parent the build that wrote it never compared (Neon V06). */
const UNCOMPARED_PARENT_SUMMARY =
  "No reliable comparison: this request continues an earlier recorded response (previous_response_id), but " +
  "the kvdiff build that recorded it did not compare the two, so its loss is unmeasured.";

/** Kinds that record no loss: a stored $0 on them is an explicit zero. */
const NO_LOSS_KINDS: ReadonlySet<string> = new Set(["NONE", "FIRST_TURN", "USAGE_UNAVAILABLE", "PREFIX_TOO_SHORT"]);
/** How the cost pass's downgrade of a legacy compaction opens its summary (also recognized on reopen). */
const LEGACY_COMPACTION_SUMMARY = "Recorded by an earlier kvdiff build as a context compaction";

/** Evidence gaps that leave a compaction the agent's own (see compactionStructureShown). */
const CONTINUITY_GAPS = new Set(["baseline_not_proven"]);
/** Compaction facts an earlier 0.2 development build stored that this build retired (schema 10). */
const RETIRED_GAP = "prefix_not_served";

/**
 * Whether a stored diagnosis (an earlier 0.2 development build's, never a 0.1.x downgrade) counts
 * loss on an agent's compaction that kvdiff no longer charges (owner decision for 0.2.0: no
 * compaction loss): a counted miss on a possible compaction with no structural gap (lane Q's
 * kept-prefix shortfall, or an unproven predecessor charged its whole prompt), or a compaction
 * confirmed only because nothing was kept in front of it, which now confirms nothing (Neon S04).
 */
function retiredCompactionLoss(d: Partial<CacheDiagnosis>): boolean {
  const c = d.compaction as Record<string, unknown> | undefined;
  if (typeof c !== "object" || c === null || Array.isArray(c)) return false;
  if (d.kind === "COMPACTED") return c.keptPrefixEmpty === true;
  if (c.confidence !== "possible" || !Array.isArray(c.evidenceGaps)) return false;
  const agentsOwn = c.evidenceGaps.every((g) => g === RETIRED_GAP || CONTINUITY_GAPS.has(g as string));
  // A possible-predecessor note sits on a turn compared with its own baseline, so its comparison
  // stands, a break (Neon U05) as much as a hit.
  if (d.kind === "HISTORY_MUTATED") return agentsOwn && c.predecessorTurnIndex === undefined;
  // A possible compaction recorded as a hit with a measured $0 (the healthy-hit exception this build
  // retired, Astra B10-03); an unknown loss is already this build's form.
  return d.kind === "NONE" && agentsOwn && c.predecessorTurnIndex === undefined && typeof d.wastedUsd === "number";
}

/**
 * A stored compaction note without the facts this build retired: the prefix_not_served gap,
 * prefixService "short" (now "unknown"), keptShortfallTokens and keptPrefixEmpty. Null when there is
 * nothing to remove.
 */
function withoutRetiredFacts(c: Record<string, unknown>): Record<string, unknown> | null {
  const gaps = Array.isArray(c.evidenceGaps) ? c.evidenceGaps : null;
  const stale = (gaps?.includes(RETIRED_GAP) ?? false) || c.prefixService === "short" || "keptShortfallTokens" in c || "keptPrefixEmpty" in c;
  if (!stale) return null;
  const { keptShortfallTokens: _shortfall, keptPrefixEmpty: _empty, ...rest } = c;
  return {
    ...rest,
    ...(gaps ? { evidenceGaps: gaps.filter((g) => g !== RETIRED_GAP) } : {}),
    // An empty kept part was never served (Neon S04), so a former "served" goes with the marker.
    ...(c.prefixService === "short" || (c.keptPrefixEmpty === true && c.prefixService === "served") ? { prefixService: "unknown" } : {}),
  };
}

/** The explanation of a stored compaction loss that is no longer counted (see retiredCompactionLoss). */
function retiredCompactionSummary(c: Record<string, unknown>, formerKind: string | undefined): string {
  const before = c.messagesBefore;
  const after = c.messagesAfter;
  const counts = Number.isFinite(before) && Number.isFinite(after) ? ` (${String(before)} → ${String(after)} messages)` : "";
  // What the earlier build recorded, so the explanation does not claim a loss it never counted (B10-07).
  const recorded =
    formerKind === "NONE" ? "as a cache hit with a measured $0" : formerKind === "COMPACTED" ? "as a confirmed compaction" : "with a counted loss";
  return (
    `Possible context compaction${counts}, recorded by an earlier kvdiff build ${recorded}. ` +
    "kvdiff counts no miss on a compaction and confirms one only when the cache reads cover a known, nonempty kept part, " +
    "so no loss is counted and the turn's loss is not measured: it counts as unmeasured, not as $0."
  );
}

export interface KvStoreOptions {
  /**
   * Test hook: called inside the open-time migration's write transactions: once in the schema step,
   * after the columns and the version are read and before anything is changed ("schema"), and in
   * each cost page after it is selected and before it is written ("reprice-page").
   */
  migrationHook?: (stage: MigrationStage) => void;
}

export type MigrationStage = "schema" | "reprice-page";

export class KvStore {
  private readonly db: DatabaseSync;
  private readonly migrationHook?: (stage: MigrationStage) => void;
  private readonly liveAggregates = new Map<string, LiveAggregate>();
  /** PRAGMA data_version when the live aggregates were last known current (see getLiveSessionSummary). */
  private dataVersion = -1;

  constructor(dbPath: string, options: KvStoreOptions = {}) {
    // Neon V09: SQLite opens "" as a private temporary database, deleted on close.
    if (dbPath.trim() === "") throw new Error("The database path is empty: pass a file path or \":memory:\".");
    this.migrationHook = options.migrationHook;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    try {
      this.open(dbPath);
    } catch (err) {
      // A failed open must not keep the file locked (on Windows it could not even be deleted).
      this.db.close();
      throw err;
    }
  }

  private open(dbPath: string): void {
    // Set before anything takes a lock: another process may be creating or migrating this database.
    this.db.exec(`PRAGMA busy_timeout = ${OPEN_BUSY_TIMEOUT_MS};`);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        command TEXT,
        healed INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        provider TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        model TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        healed INTEGER NOT NULL DEFAULT 0,
        heal_changes_json TEXT NOT NULL,
        usage_json TEXT NOT NULL,
        cost_usd REAL NOT NULL,
        cache_hit_rate REAL NOT NULL,
        wasted_usd REAL NOT NULL,
        break_kind TEXT NOT NULL,
        diagnosis_json TEXT NOT NULL,
        raw_request_body TEXT NOT NULL,
        raw_request_body_gz BLOB,
        explicit_key TEXT,
        first_user_hash TEXT,
        system_hash TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        cache_read_cost_usd REAL NOT NULL DEFAULT 0,
        cache_write_cost_usd REAL NOT NULL DEFAULT 0,
        uncached_input_cost_usd REAL NOT NULL DEFAULT 0,
        cost_status TEXT,
        response_id TEXT,
        previous_response_id TEXT,
        request_started_ms INTEGER,
        body_status TEXT,
        cache_ttl_min_ms INTEGER,
        cache_ttl_max_ms INTEGER,
        generation_status TEXT,
        cost_uncertain TEXT,
        fp_version INTEGER,
        history_hashes TEXT,
        FOREIGN KEY (session_id) REFERENCES sessions(id)
      );

      CREATE INDEX IF NOT EXISTS idx_turns_session_turn
        ON turns (session_id, turn_index);
    `);

    this.migrateTurnsTable();
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);

    if (dbPath !== ":memory:" && process.platform !== "win32") {
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        // best-effort POSIX file permission tightening
      }
    }
  }

  /**
   * Brings the database to this build's schema and settles the rows older builds wrote.
   *
   * The schema step is one write transaction (N13): the columns and the version are read under the
   * write lock, so a second process opening the same database at the same moment waits and then
   * finds the finished schema (no "duplicate column name"), and the once-per-database steps (the
   * reset of the versions, the injected-key cleanup, the excerpt provenance) are committed together
   * with the version that says they are done. A process that arrives later therefore resets
   * nothing, and an interrupted open leaves either the old database untouched or one whose
   * remaining rows are simply still marked pending.
   *
   * The passes after it run on every open and only pick up pending rows (fp_version or
   * cost_version NULL), a bounded batch per transaction: resumable, and safe to run from several
   * processes at once.
   */
  private migrateTurnsTable(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.migrateSchema();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    // Every open, not once: an older build can keep writing rows with its own algorithm into a
    // migrated database, and those rows must be comparable with the ones this build writes.
    this.recomputeFingerprints();
    this.repriceOlderRows();
    this.db.exec(`
      DROP INDEX IF EXISTS idx_turns_session_first_user;
      DROP INDEX IF EXISTS idx_turns_session_system_hash;
      CREATE INDEX IF NOT EXISTS idx_turns_session_first_user_started
        ON turns (session_id, first_user_hash, ${STARTED} DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_turns_session_system_hash_started
        ON turns (session_id, provider, system_hash, ${STARTED} DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_turns_session_explicit_key
        ON turns (session_id, explicit_key, turn_index DESC);
      CREATE INDEX IF NOT EXISTS idx_turns_session_first_user_count
        ON turns (session_id, first_user_hash, explicit_key, message_count);
      CREATE INDEX IF NOT EXISTS idx_turns_session_response_id
        ON turns (session_id, response_id);
    `);
  }

  /** The schema step of migrateTurnsTable(): runs inside its write transaction. */
  private migrateSchema(): void {
    const cols = this.db.prepare("PRAGMA table_info(turns)").all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    const version = Number((this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    this.migrationHook?.("schema");
    if (!existing.has("raw_request_body_gz")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN raw_request_body_gz BLOB;");
    }
    if (!existing.has("explicit_key")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN explicit_key TEXT;");
    }
    if (!existing.has("first_user_hash")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN first_user_hash TEXT;");
    }
    if (!existing.has("system_hash")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN system_hash TEXT;");
    }
    if (!existing.has("message_count")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0;");
    }
    if (!existing.has("cache_read_cost_usd")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN cache_read_cost_usd REAL NOT NULL DEFAULT 0;");
    }
    if (!existing.has("cache_write_cost_usd")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN cache_write_cost_usd REAL NOT NULL DEFAULT 0;");
    }
    if (!existing.has("uncached_input_cost_usd")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN uncached_input_cost_usd REAL NOT NULL DEFAULT 0;");
    }
    if (!existing.has("cost_status")) {
      // Rows recorded before cost status were priced by an older, unverified rate table, and rows from
      // 0.1.x got zero-filled cost components above. Their dollars are reported as unavailable (legacy),
      // not as $0. Local inference was a real $0 then too.
      this.db.exec("ALTER TABLE turns ADD COLUMN cost_status TEXT;");
      this.db.exec(
        "UPDATE turns SET cost_status = CASE WHEN provider = 'local-openai' THEN 'local' ELSE 'legacy' END WHERE cost_status IS NULL;"
      );
    }
    // Lineage (kvdiff 0.2): provider response IDs, Responses API parents and request start times.
    // Nullable, so rows from older versions stay valid; they order by completion time instead.
    if (!existing.has("response_id")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN response_id TEXT;");
    }
    if (!existing.has("previous_response_id")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN previous_response_id TEXT;");
    }
    if (!existing.has("request_started_ms")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN request_started_ms INTEGER;");
    }
    if (!existing.has("body_status")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN body_status TEXT;");
    }
    // The cache lifetime the turn's prefix was written with, so an expiry can be judged after its body is gone.
    if (!existing.has("cache_ttl_min_ms")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN cache_ttl_min_ms INTEGER;");
    }
    if (!existing.has("cache_ttl_max_ms")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN cache_ttl_max_ms INTEGER;");
    }
    if (!existing.has("generation_status")) {
      // NULL on older rows reads as complete on a 2xx response, else provider_error (see GenerationStatus).
      this.db.exec("ALTER TABLE turns ADD COLUMN generation_status TEXT;");
    }
    if (!existing.has("cost_uncertain")) {
      // The assumptions a known cost rests on (e.g. contradictory cache-write counters); NULL on older rows.
      this.db.exec("ALTER TABLE turns ADD COLUMN cost_uncertain TEXT;");
    }
    if (!existing.has("fp_version")) {
      // Fingerprint algorithm a row was written with (FINGERPRINT_VERSION). NULL: written by an older
      // build (before or after this migration), so recomputed from its body on the next open.
      this.db.exec("ALTER TABLE turns ADD COLUMN fp_version INTEGER;");
    }
    if (!existing.has("history_hashes")) {
      // Versioned per-message prefix hashes (see encodeHistory) that prove ancestry between turns.
      this.db.exec("ALTER TABLE turns ADD COLUMN history_hashes TEXT;");
    }
    if (!existing.has("cost_version")) {
      // Cost and measurement semantics (COST_VERSION). NULL: written by an older build, re-evaluated once.
      this.db.exec("ALTER TABLE turns ADD COLUMN cost_version INTEGER;");
    }
    if (!existing.has("excerpt_unverified")) {
      // 1: the diagnosis keeps excerpts whose source turn was never recorded (see EXCERPT_UNVERIFIED_JSON).
      this.db.exec("ALTER TABLE turns ADD COLUMN excerpt_unverified INTEGER;");
    }
    // Partial indexes keep the every-open passes below to the rows they still have to fix.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_turns_fp_pending ON turns (id) WHERE fp_version IS NULL;
      DROP INDEX IF EXISTS idx_turns_cost_pending;
      CREATE INDEX IF NOT EXISTS idx_turns_cost_version_pending ON turns (id) WHERE cost_version IS NULL;
      CREATE INDEX IF NOT EXISTS idx_turns_excerpt_unverified ON turns (session_id) WHERE excerpt_unverified = 1;
      CREATE INDEX IF NOT EXISTS idx_turns_no_body ON turns (session_id)
        WHERE length(raw_request_body) = 0 AND COALESCE(length(raw_request_body_gz), 0) = 0;
    `);
    if (version < SCHEMA_VERSION) {
      // Older builds stored the key --heal-cache-key injected (kvdiff-<session>) as the conversation's
      // explicit key. The fingerprint pass below drops it by the row's own heal record (keyProvenance),
      // a bodyless row included: a blanket reset here also erased a client's own key spelled that way
      // on a row healed for another reason (Neon S12, Astra B8-03).
      // Collapsed chain (see SCHEMA_VERSION): every row a development build settled is re-evaluated
      // from its stored data by the passes below, like a 0.1.x row.
      // A schema-10 database is the one exception: every bodyless row it settled already has this
      // build's key form, which a second pass cannot reproduce (a hashed key is dropped, see
      // storedKeyId), so only those whose key that build kept as written are taken again (Neon T01).
      // A bodyless row is one with no stored body, whatever its fp_version: --no-store-body and a
      // prune leave that build's own version (6) on it, not 0 (Neon U04).
      // A schema-11 database is settled by this build's rules except for fingerprints (version 8):
      // those are recomputed from every stored body, and its bodyless rows are kept as above. Its
      // cost pass is not re-run: the rows it re-evaluated cannot be re-evaluated again from what it
      // wrote, and a second pass would withdraw that build's own confirmations whose bodies are gone.
      // Neon V19: from 10, a bodyless row is taken again only when the key pass would change its key;
      // a row on its own minted partition keeps its fingerprint like every other bodyless row.
      // Schema 11 already ran that key pass.
      const keepSettledBodyless = `UPDATE turns SET fp_version = NULL WHERE fp_version IS NOT NULL AND ${HAS_STORED_BODY};`;
      this.db.exec(
        version === 11
          ? keepSettledBodyless
          : version === 10
            ? `${keepSettledBodyless}
               UPDATE turns SET cost_version = NULL WHERE cost_version IS NOT NULL;`
            : "UPDATE turns SET fp_version = NULL, cost_version = NULL WHERE fp_version IS NOT NULL OR cost_version IS NOT NULL;"
      );
      if (version === 10) this.retakeRawUnprovenKeys();
    }
    this.quarantineUnreadableRows();
    // Once per database (H5): rows any earlier build settled get their excerpt provenance too, and
    // lose excerpts whose possible source body is already gone.
    if (version < SCHEMA_VERSION) this.backfillExcerptProvenance();
    this.scrubOlderRowsExcerpts();
    // Committed with the steps above: from here on only pending rows are left to settle.
    if (version < SCHEMA_VERSION) this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }

  /**
   * A schema-10 bodyless row whose `unproven-key:` key that build kept as written although it is a
   * client's key (Neon T01): pending again, so the fingerprint pass hashes it. The row's own minted
   * partition, which the pass would write again, stays settled (Neon V19).
   */
  private retakeRawUnprovenKeys(): void {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, turn_index, healed, heal_changes_json, explicit_key FROM turns
         WHERE fp_version IS NOT NULL AND explicit_key GLOB '${UNPROVEN_KEY_PREFIX}*'`
      )
      .all() as Array<{ id: number; session_id: string; turn_index: number; healed: number; heal_changes_json: string | null; explicit_key: string }>;
    const retake = this.db.prepare("UPDATE turns SET fp_version = NULL WHERE id = ?");
    for (const r of rows) {
      const provenance = keyProvenance(r.healed === 1, parseHealChanges(r.heal_changes_json));
      if (storedKeyId(r.explicit_key, r.session_id, provenance, Number(r.turn_index)) !== r.explicit_key) retake.run(r.id);
    }
  }

  /** Runs `fn` in one transaction (rolled back on error). */
  private inTransaction(fn: () => void, immediate = false): void {
    this.db.exec(immediate ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Rows written without this build's fingerprint (fp_version NULL: kvdiff 0.1.x, the previous builds
   * of 0.2, or any older build writing into a migrated database) are recomputed from their stored
   * body, history hashes included, so a resumed conversation links to them. A key --heal-cache-key
   * injected (kvdiff-<session>) is never a conversation key. A row without a body keeps its columns
   * (minus an injected key, and with a client key an earlier build stored raw replaced by its hash,
   * N15) and gets fp_version 0: its history cannot be proven. Pages by rowid, a bounded batch per
   * transaction; each row is marked when done, so an interrupted pass resumes.
   */
  private recomputeFingerprints(): void {
    const select = this.db.prepare(`
      SELECT id, session_id, turn_index, provider, healed, heal_changes_json, explicit_key, raw_request_body, raw_request_body_gz FROM turns
      WHERE fp_version IS NULL AND id > ? ORDER BY id LIMIT ${MIGRATION_BATCH}
    `);
    // Only rows still pending: another process may have settled one since this batch was read (R21).
    const recomputed = this.db.prepare(`
      UPDATE turns SET explicit_key = ?, first_user_hash = ?, system_hash = ?, message_count = ?,
        previous_response_id = COALESCE(?, previous_response_id), history_hashes = ?, fp_version = ?
      WHERE id = ? AND fp_version IS NULL
    `);
    // A bodyless row's history hashes come from an older algorithm and prove nothing (R21).
    const bodiless = this.db.prepare(
      "UPDATE turns SET fp_version = 0, explicit_key = ?, history_hashes = NULL WHERE id = ? AND fp_version IS NULL"
    );
    let after = 0;
    for (;;) {
      let rows: Array<{
        id: number;
        session_id: string;
        turn_index: number;
        provider: string;
        healed: number;
        heal_changes_json: string;
        explicit_key: string | null;
        raw_request_body: string;
        raw_request_body_gz: Uint8Array | null;
      }> = [];
      // The batch is read and written in one write transaction (R21).
      this.inTransaction(() => {
        rows = select.all(after) as unknown as typeof rows;
        for (const r of rows) {
          const provenance = keyProvenance(r.healed === 1, parseHealChanges(r.heal_changes_json));
          const turnIndex = Number(r.turn_index);
          const body = decodeStoredBody(r.raw_request_body, r.raw_request_body_gz);
          if (body === null || body.length === 0) {
            bodiless.run(storedKeyId(r.explicit_key, r.session_id, provenance, turnIndex), r.id);
            continue;
          }
          const fp = withoutInjectedKey(
            r.session_id,
            r.provider as ProviderKind,
            extractConversationFingerprint(r.provider as ProviderKind, Buffer.from(body, "utf8")),
            body,
            provenance,
            turnIndex
          );
          recomputed.run(
            fp.explicitKey,
            fp.firstUserHash,
            fp.systemHash,
            fp.messageCount,
            fp.previousResponseId ?? null,
            encodeHistory(fp.history),
            FINGERPRINT_VERSION,
            r.id
          );
        }
      }, true);
      if (rows.length === 0) return;
      after = rows[rows.length - 1]!.id;
    }
  }

  /**
   * Rows written by an older build (cost_version NULL: every 0.1.x row, rows an earlier 0.2 build
   * already marked priced, and rows an older build wrote into a migrated database) are re-evaluated
   * once with this build's cost and measurement semantics:
   * - priced with the current dated table at the request start (unsupported aliases and other
   *   provider families become unpriced), failed generations unmeasured (local stays $0), and a
   *   prompt total rebuilt from the four counters persisted with the usage;
   * - a dollar loss only from a recorded token loss; a no-loss kind keeps $0 only when it recorded $0
   *   (then wastedTokens 0 is written as the explicit zero); anything else is an unknown loss;
   * - a COMPACTED diagnosis from before the strict rule is an ordinary miss (HISTORY_MUTATED) with
   *   its compaction facts kept as "possible".
   * A row without usage counters or a model is settled as legacy. Each page is selected and written
   * inside one write transaction, and only the price fields of the diagnosis are set (json_set), so
   * a concurrent prune's excerpt cleanup is never overwritten (R01). Bodies are read only for an
   * Anthropic row with cache writes and no stored TTL policy (R13).
   */
  private repriceOlderRows(): void {
    const select = this.db.prepare(`
      SELECT id, session_id, turn_index, provider, model, status_code, usage_json, diagnosis_json, timestamp_ms, request_started_ms, generation_status,
        cost_status, cache_ttl_max_ms, first_user_hash, explicit_key, previous_response_id
      FROM turns WHERE cost_version IS NULL AND id > ? ORDER BY id LIMIT ${MIGRATION_BATCH}
    `);
    let after = 0;
    for (;;) {
      let rows: RepriceRow[] = [];
      this.db.exec("BEGIN IMMEDIATE");
      try {
        rows = select.all(after) as unknown as RepriceRow[];
        this.migrationHook?.("reprice-page");
        for (const r of rows) this.repriceRow(r);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
      if (rows.length === 0) return;
      after = Number(rows[rows.length - 1].id);
    }
  }

  private repriceRow(r: RepriceRow): void {
    const provider = r.provider as ProviderKind;
    const model = typeof r.model === "string" ? r.model.trim() : "";
    const parsedUsage = parseLegacyUsage(r.usage_json);
    // Older OpenAI and Gemini usage has no write-count provenance: a zero there means "not
    // reported" (writes billed inside input), never an exact zero write (N06).
    const writeInferred =
      parsedUsage !== null &&
      (provider === "openai" || provider === "gemini") &&
      parsedUsage.cacheWriteImplied === undefined &&
      parsedUsage.cacheWriteTokens === 0 &&
      parsedUsage.reported?.cacheWrite !== true;
    const usage = parsedUsage && writeInferred ? { ...parsedUsage, cacheWriteImplied: true } : parsedUsage;
    // A total rebuilt from four counters, with no record of which ones the provider reported, is not
    // a measured prompt: it backs the hit rate, but not a price (M15).
    // A total an earlier pass rebuilt carries totalPromptSynthesized, so a later re-evaluation still
    // knows it was not reported (M15).
    const totalSynthesized =
      usage !== null && (!hasCount(r.usage_json, "totalPromptTokens") || parseObject(r.usage_json)?.totalPromptSynthesized === true);
    const priceable = usage !== null && (!totalSynthesized || usage.reported !== undefined);
    const diagnosis = (parseObject(r.diagnosis_json) ?? {}) as Partial<CacheDiagnosis>;
    const complete = generationStatusOf(r) === "complete";
    let status: CostStatus;
    let est: ReturnType<typeof estimateCost> | null = null;
    let ttl1h = false;
    const atMs = Number(r.request_started_ms ?? r.timestamp_ms);
    // Local inference is a real $0 whatever the usage says: the local-openai provider, or a local model
    // prefix (ollama/, local/, vllm/) under any provider, as live pricing reads it (Neon V17).
    const local = r.cost_status === "local" || lookupModelPricingInfo(model, provider).tier === "local";
    if (!usage || model.length === 0 || (!priceable && !local)) {
      const unavailable = parseObject(r.usage_json)?.usageAvailable === false;
      status = local ? "local" : unavailable ? "unmeasured" : "legacy";
    } else {
      const measured = costStatusFor(model, provider, usage);
      status = !complete && measured !== "local" ? "unmeasured" : measured;
      if (provider === "anthropic" && usage.cacheWriteTokens > 0) {
        if (r.cache_ttl_max_ms !== null && r.cache_ttl_max_ms !== undefined) {
          ttl1h = Number(r.cache_ttl_max_ms) === 60 * 60_000;
        } else {
          // Same rule as a live turn: a request asking for a 1h breakpoint bills unsplit writes at the 1h rate.
          const b = this.db
            .prepare("SELECT raw_request_body, raw_request_body_gz FROM turns WHERE id = ?")
            .get(r.id) as { raw_request_body: string; raw_request_body_gz: Uint8Array | null } | undefined;
          const body = b ? decodeStoredBody(b.raw_request_body, b.raw_request_body_gz) : null;
          ttl1h = body ? cacheTtlMs(provider, parseObject(body)) === 60 * 60_000 : false;
        }
      }
      est = estimateCost(model, usage, 0, { provider, ttl1h, atMs });
    }
    const known = isCostAvailable(status);

    // A compaction recorded under the earlier rule (no confidence) is an ordinary miss now. One an
    // earlier pass already downgraded (its summary says so) is rebuilt the same way, so the pass is a
    // fixed point and a development build's unbounded downgrade loss is bounded too (D02).
    const downgrade =
      (diagnosis.kind === "COMPACTED" && diagnosis.compaction?.confidence === undefined) ||
      (diagnosis.kind === "HISTORY_MUTATED" &&
        typeof diagnosis.summary === "string" &&
        diagnosis.summary.startsWith(LEGACY_COMPACTION_SUMMARY));
    // No compaction loss (schema 10): a development build's counted loss on an agent's compaction is
    // unmeasured now, never $0. A 0.1.x downgrade above stays an ordinary miss (D02).
    // A compaction an earlier development build confirmed is checked against this build's proof from
    // the stored requests and counts; one the proof no longer backs, or whose evidence is gone, is
    // withdrawn to a possible compaction (Astra R04, historical part). This build's own rows are
    // priced when recorded and only come back here after a schema reset, which re-confirms them while
    // their bodies are stored; one recorded without bodies would be withdrawn, so a later reset must
    // leave settled rows out, as the step from schema 11 to 12 leaves out the whole cost pass.
    // Astra B11-01: one whose requests this build reads as no compaction at all (a structural gap, or
    // no compaction shape) is an ordinary history change, rebuilt like a downgrade with the gaps found.
    const recheck = downgrade ? null : this.recheckConfirmation(r, diagnosis);
    const reclassified = recheck?.outcome === "not_compaction" ? recheck.gaps : null;
    // Round 12: a reclassified turn follows the ordinary rules, so a healthy hit against the baseline
    // is no break (kind NONE, measured $0); a 0.1.x downgrade keeps its own rule (D02).
    const rebuilt = downgrade || reclassified !== null;
    const baseline = rebuilt ? this.legacyBaselinePrompt(r, diagnosis.prevTurnIndex) : null;
    const billedNow = usage ? effectivePromptTokens({ ...usage, effectivePromptTokens: undefined }) : 0;
    const healthyRecheck =
      reclassified !== null &&
      baseline !== null &&
      measurementEligible(usage, complete, "NONE") &&
      healthyHit(provider, baseline.promptTokens, billedNow, usage!.cacheReadTokens);
    const ordinaryMiss = rebuilt && !healthyRecheck;
    const unmeasuredCompaction = !rebuilt && (retiredCompactionLoss(diagnosis) || recheck?.outcome === "unproven");
    const kind = ordinaryMiss ? "HISTORY_MUTATED" : healthyRecheck || unmeasuredCompaction ? "NONE" : (diagnosis.kind ?? "UNKNOWN");
    // Only a measurement backs a loss figure, a zero included (N02): an unmeasured turn's $0 is unknown.
    const measuredUsage = measurementEligible(usage, complete, kind);
    // The earlier compaction rule counted every uncached token as re-cache; as an ordinary miss only
    // the baseline's prompt could have been lost, so the loss is rebuilt from it, or unknown (D02).
    let lost: number | null | undefined = healthyRecheck ? 0 : diagnosis.wastedTokens;
    if (ordinaryMiss) {
      lost =
        measuredUsage && baseline !== null
          ? Math.max(0, Math.min(baseline.promptTokens, effectivePromptTokens({ ...usage!, effectivePromptTokens: undefined })) - usage!.cacheReadTokens)
          : null;
    }
    let wastedUsd: number | null;
    let explicitZero = false;
    // A first turn that was compared with nothing has an unknown loss, never a measured $0 (R10). A
    // build that withheld the comparison because an earlier request had already opened with this
    // request's first message (its candidate rejected as opener_sent_before) but did not mark the
    // turn left a measured $0: the persisted rejection repairs it (Astra B9-02). A build that never
    // looked (no compaction candidate, so no rejection) is repaired from the stored openers (round 11).
    const openerReplayed =
      kind === "FIRST_TURN" &&
      diagnosis.baselineUnreliable !== true &&
      (diagnosis.prevTurnIndex ?? null) === null &&
      (diagnosis.compactionCandidateRejected?.reason === "opener_sent_before" || this.openerSentEarlier(r));
    // A first turn that names a parent response continues a conversation, so it was never a first turn
    // (Neon V06, Astra round 12): as live (U08), its loss is unknown, whether the parent was not
    // recorded, failed, or was recorded but the build that wrote this row did not compare them.
    const continuation =
      kind === "FIRST_TURN" &&
      diagnosis.baselineUnreliable !== true &&
      (diagnosis.prevTurnIndex ?? null) === null &&
      typeof r.previous_response_id === "string" &&
      r.previous_response_id.length > 0;
    const uncompared = kind === "FIRST_TURN" && (diagnosis.baselineUnreliable === true || openerReplayed || continuation);
    if (!measuredUsage || uncompared || unmeasuredCompaction) {
      wastedUsd = null;
    } else if (typeof lost === "number" && Number.isFinite(lost)) {
      if (lost > 0) {
        const expected = ordinaryMiss && baseline ? baseline.promptTokens : usage!.cacheReadTokens + lost;
        wastedUsd = known && est ? estimateCost(model, usage!, expected, { provider, ttl1h, atMs }).wastedUsd : null;
      } else {
        wastedUsd = rebuilt || (diagnosis.wastedUsd !== null && diagnosis.wastedUsd !== undefined) ? 0 : null;
      }
    } else if (!ordinaryMiss && NO_LOSS_KINDS.has(kind) && diagnosis.wastedUsd === 0) {
      wastedUsd = 0;
      explicitZero = true;
    } else {
      wastedUsd = null;
    }

    // Persist a prompt total rebuilt from the four counters (R08), the effective size (N05) and an
    // inferred unreported write (N06). The row was read inside this transaction and usage is never
    // pruned, so the rewrite loses nothing.
    // The effective size is recomputed from the counters: a stale one an earlier build stored is replaced.
    const effective = usage ? withEffectivePrompt(usage).effectivePromptTokens : undefined;
    let usagePatch: string | null = null;
    if (usage) {
      const { effectivePromptTokens: _stale, ...storedUsage } = parseObject(r.usage_json) ?? {};
      const patched = JSON.stringify({
        ...storedUsage,
        ...(totalSynthesized ? { totalPromptTokens: usage.totalPromptTokens, totalPromptSynthesized: true } : {}),
        ...(effective !== undefined ? { effectivePromptTokens: effective } : {}),
        ...(writeInferred ? { cacheWriteImplied: true } : {}),
      });
      if (patched !== r.usage_json) usagePatch = patched;
    }
    // The hit rate is the share of the effective (billed) prompt read from cache, recomputed for every
    // measured row, so a reconciled prompt or a rate an earlier build stored never survives (N05).
    // Measured means what the loss above means (S04): a row that is not a measurement has no rate.
    const billedPrompt = usage ? effectivePromptTokens({ ...usage, effectivePromptTokens: undefined }) : 0;
    const hitRate =
      measuredUsage && billedPrompt > 0 ? Math.min(1, Math.max(0, usage!.cacheReadTokens / billedPrompt)) : null;
    const sets: string[] = ["'$.wastedUsd', ?", "'$.cacheHitRate', ?"];
    const params: Array<string | number | null> = [wastedUsd, hitRate];
    if (explicitZero) sets.push("'$.wastedTokens', 0");
    if (openerReplayed || continuation) {
      sets.push("'$.baselineUnreliable', json('true')", "'$.summary', ?");
      params.push(openerReplayed ? OPENER_SEEN_SUMMARY : this.recordedParent(r) ? UNCOMPARED_PARENT_SUMMARY : PARENT_MISSING_SUMMARY);
    }
    let diagnosisExpr = "diagnosis_json";
    if (rebuilt) {
      // The compaction note it keeps: a 0.1.x one gets the continuity gap it always lacked (D02); one
      // whose structural gaps were found (B11-01, here or on an earlier pass) keeps those, without a
      // service claim; one with no compaction shape has no note at all.
      const note = diagnosis.compaction as unknown;
      const storedNote = typeof note === "object" && note !== null && !Array.isArray(note) ? (note as Record<string, unknown>) : null;
      const storedGaps = Array.isArray(storedNote?.evidenceGaps)
        ? (storedNote.evidenceGaps as unknown[]).filter((g) => typeof g === "string" && !CONTINUITY_GAPS.has(g))
        : [];
      const structural = reclassified ?? (storedGaps.length > 0 ? storedGaps : null);
      const noShape = reclassified !== null ? reclassified.length === 0 : storedNote === null;
      // No timing is rebuilt for the ordinary miss; an unknown loss has no token count either.
      const removed = typeof lost === "number" ? ["'$.wastedMs'"] : ["'$.wastedMs'", "'$.wastedTokens'"];
      // The old explanation (its advice and dollar figures) is replaced, not appended to.
      const prevIndex = diagnosis.prevTurnIndex;
      // The baseline's prompt bounds the loss; it does not show the provider had cached all of it (F05).
      const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
      sets.push(`'$.kind', '${kind}'`, "'$.summary', ?");
      params.push(
        healthyRecheck
          ? `${LEGACY_COMPACTION_SUMMARY}, but its requests are not structured as one. It is a healthy cache hit: ` +
            `${fmt(usage!.cacheReadTokens)} of its ${fmt(billedNow)} prompt tokens were read from cache, within the ` +
            `tolerated margin of baseline turn #${prevIndex}'s ${fmt(baseline!.promptTokens)}-token prompt, so no loss is counted.`
          : `${LEGACY_COMPACTION_SUMMARY} under a rule that also matched ordinary edits, ` +
          "so it is counted as an ordinary history change. " +
          (typeof lost === "number" && baseline !== null
            ? `Estimated ordinary loss: ${fmt(lost)} prompt tokens not read from cache, bounded by baseline turn ` +
              `#${prevIndex}'s ${fmt(baseline.promptTokens)}-token prompt (how much of that prompt was cached is not known).`
            : !measuredUsage
              ? "Its loss is unknown: this turn's usage is not a complete measurement."
              : "Its loss is unknown: no eligible earlier turn of this session is recorded as its baseline, so it cannot be rebuilt.")
      );
      if (noShape) removed.push("'$.compaction'");
      else {
        sets.push(
          "'$.compaction.confidence', 'possible'",
          "'$.compaction.expected', json('false')",
          "'$.compaction.evidenceGaps', json(?)",
          "'$.compaction.recacheUsd', json('null')"
        );
        params.push(JSON.stringify(structural ?? ["baseline_not_proven"]));
        if (structural !== null) {
          sets.push("'$.compaction.prefixService', 'unknown'");
          removed.push("'$.compaction.attribution'", "'$.compaction.keptPrefixEmpty'", "'$.compaction.keptShortfallTokens'");
        }
      }
      if (typeof lost === "number") {
        sets.push("'$.wastedTokens', ?");
        params.push(lost);
      }
      diagnosisExpr = `json_remove(diagnosis_json, ${removed.join(", ")})`;
    } else if (typeof diagnosis.compaction === "object" && diagnosis.compaction !== null && !Array.isArray(diagnosis.compaction)) {
      const stored = diagnosis.compaction as unknown as Record<string, unknown>;
      const cleaned = withoutRetiredFacts(stored);
      if (unmeasuredCompaction) {
        // The loss is not measured: no tokens, dollars or time, and no confirmation.
        // No attribution (there is no re-cache to attribute), and the evidence gaps a possible compaction
        // always carries: an explicit empty list when nothing structural is missing (Neon T05).
        const { attribution: _attribution, ...c } = cleaned ?? stored;
        const gaps = Array.isArray(c.evidenceGaps) ? c.evidenceGaps : [];
        sets.push("'$.kind', 'NONE'", "'$.wastedTokens', 0", "'$.summary', ?", "'$.compaction', json(?)");
        params.push(
          retiredCompactionSummary(c, diagnosis.kind),
          JSON.stringify({ ...c, confidence: "possible", expected: false, evidenceGaps: gaps, prefixService: "unknown", recacheUsd: null })
        );
        diagnosisExpr = "json_remove(diagnosis_json, '$.wastedMs')";
      } else {
        // A service claim on a note that was never confirmed is re-checked (Astra R04, round 11); a
        // confirmation kept above was re-checked already.
        const claimCleared =
          kind !== "COMPACTED" && (cleaned ?? stored).prefixService === "served" && !this.serviceClaimStands(r, diagnosis);
        if (cleaned) {
          sets.push("'$.compaction', json(?)");
          params.push(JSON.stringify({ ...cleaned, ...(claimCleared ? { prefixService: "unknown" } : {}), recacheUsd: kind === "COMPACTED" ? wastedUsd : null }));
        } else {
          // A compaction's one-time re-cache cost is the same figure as its wasted dollars, so the two
          // are repriced together (N35). Only a confirmed compaction has one.
          sets.push("'$.compaction.recacheUsd', ?");
          params.push(kind === "COMPACTED" ? wastedUsd : null);
          if (claimCleared) sets.push("'$.compaction.prefixService', 'unknown'");
        }
      }
    }
    this.db
      .prepare(`
        UPDATE turns SET cost_status = ?, cost_usd = ?, cache_read_cost_usd = ?, cache_write_cost_usd = ?,
          uncached_input_cost_usd = ?, wasted_usd = ?, cost_uncertain = ?, cost_version = ${COST_VERSION},
          break_kind = COALESCE(?, break_kind),
          cache_hit_rate = COALESCE(?, 0),
          usage_json = COALESCE(?, usage_json),
          diagnosis_json = json_set(${diagnosisExpr}, ${sets.join(", ")})
        WHERE id = ? AND cost_version IS NULL
      `)
      .run(
        status,
        known && est ? est.costUsd : 0,
        known && est ? est.cacheReadCostUsd : 0,
        known && est ? est.cacheWriteCostUsd : 0,
        known && est ? est.inputCostUsd : 0,
        known ? (wastedUsd ?? 0) : 0,
        known && est && est.uncertainReasons.length > 0 ? JSON.stringify(est.uncertainReasons) : null,
        ordinaryMiss ? "HISTORY_MUTATED" : healthyRecheck || unmeasuredCompaction ? "NONE" : null,
        hitRate,
        usagePatch,
        ...params,
        r.id
      );
  }

  /**
   * The billed prompt of the baseline an older diagnosis recorded (prevTurnIndex), when that turn is
   * an eligible comparison: an earlier turn (lower turn index, another row) of the same session and
   * provider, a successful, complete generation with measured usage, whose request did not start
   * after this one's when both starts are known (equal starts allowed). Null otherwise, also for a
   * reference to the row itself or to another provider's turn (F04).
   */
  /**
   * This build's verdict on a stored confirmed compaction (see recheckConfirmedCompaction), null for
   * any other row: its baseline turn, the two request bodies and both measurements are read back,
   * and a missing one leaves it unproven.
   */
  private recheckConfirmation(r: RepriceRow, d: Partial<CacheDiagnosis>): CompactionRecheck | null {
    if (d.kind !== "COMPACTED" || d.compaction?.confidence !== "confirmed") return null;
    return this.recheckCompactionNote(r, d);
  }

  /**
   * Whether a stored note's claim that the kept part was served still holds under this build's proof,
   * from the same evidence a confirmation is re-checked with (Astra R04, round 11): a note on a turn
   * that was never confirmed keeps "served" only when the requests still have a compaction's shape and
   * the counts still show the service; otherwise, or with the evidence gone, the claim is cleared.
   */
  private serviceClaimStands(r: RepriceRow, d: Partial<CacheDiagnosis>): boolean {
    const verdict = this.recheckCompactionNote(r, d);
    return verdict.outcome === "confirmed" || (verdict.outcome === "not_compaction" && verdict.served);
  }

  /** The re-check behind recheckConfirmation() and serviceClaimStands(), for any stored note. */
  private recheckCompactionNote(r: RepriceRow, d: Partial<CacheDiagnosis>): CompactionRecheck {
    const unproven: CompactionRecheck = { outcome: "unproven" };
    const curr = parseLegacyUsage(r.usage_json);
    // The evidence is the turn the note was judged against: its own possible predecessor when it names
    // one, else the comparison baseline (Astra R04, round 12). The ordinary loss keeps prevTurnIndex.
    const prevIndex = d.compaction?.predecessorTurnIndex ?? d.prevTurnIndex;
    if (!curr || !cacheMeasured(curr) || typeof prevIndex !== "number" || !Number.isInteger(prevIndex)) return unproven;
    // Neon U09: a row whose own generation did not complete proves nothing, and the baseline must be
    // one any comparison could use (see legacyBaselinePrompt): earlier, successful, complete,
    // measured, not started after this row, and on the same model.
    if (generationStatusOf(r) !== "complete" || prevIndex >= Number(r.turn_index)) return unproven;
    const body = (id: number) => {
      const b = this.db.prepare("SELECT raw_request_body, raw_request_body_gz FROM turns WHERE id = ?").get(id) as
        | { raw_request_body: string; raw_request_body_gz: Uint8Array | null }
        | undefined;
      return b ? decodeStoredBody(b.raw_request_body, b.raw_request_body_gz) : null;
    };
    const prev = this.db
      .prepare(`
        SELECT id, usage_json FROM turns
        WHERE session_id = ? AND turn_index = ? AND id != ? AND provider = ? AND model IS ?
          ${KvStore.BASELINE_ELIGIBLE}
        ORDER BY id LIMIT 1
      `)
      .get(
        r.session_id, prevIndex, r.id, r.provider, r.model ?? null, r.request_started_ms ?? null, r.request_started_ms ?? null
      ) as { id: number; usage_json: string } | undefined;
    const prevUsage = prev ? parseLegacyUsage(prev.usage_json) : null;
    if (!prev || !prevUsage || !cacheMeasured(prevUsage)) return unproven;
    const strip = (u: TokenUsage): TokenUsage => ({ ...u, effectivePromptTokens: undefined });
    return recheckConfirmedCompaction(r.provider as ProviderKind, body(Number(prev.id)), body(Number(r.id)), strip(prevUsage), strip(curr));
  }

  /**
   * Whether a turn the live parent lookup would use produced the response this row names
   * (previous_response_id): same session and provider, successful, complete and measured.
   */
  private recordedParent(r: RepriceRow): boolean {
    const row = this.db
      .prepare(`
        SELECT 1 AS found FROM turns
        WHERE session_id = ? AND response_id = ? AND provider = ? AND id != ?
          AND status_code >= 200 AND status_code < 300 AND break_kind != 'USAGE_UNAVAILABLE'
          AND (generation_status IS NULL OR generation_status = 'complete')
        LIMIT 1
      `)
      .get(r.session_id, r.previous_response_id, r.provider, r.id);
    return row !== undefined;
  }

  /**
   * Whether an earlier turn the live opener search would read already opened with this row's first
   * message (see selectBaseline): same session, provider and conversation key, an eligible turn whose
   * request started before this one. A continuation of a named parent is not an opener search. A row
   * whose conversation identity cannot be recovered is not read (AMBIGUOUS_CONVERSATION).
   */
  private openerSentEarlier(r: RepriceRow): boolean {
    if (!r.first_user_hash || r.previous_response_id) return false;
    const started = r.request_started_ms ?? r.timestamp_ms;
    const seen = this.db
      .prepare(`
        SELECT 1 AS seen FROM turns
        WHERE session_id = ? AND first_user_hash = ? AND explicit_key IS ? AND id != ? AND provider = ?
          AND status_code >= 200 AND status_code < 300
          AND (generation_status IS NULL OR generation_status = 'complete') AND break_kind != 'USAGE_UNAVAILABLE'
          AND ${STARTED} < ?
          AND NOT ${AMBIGUOUS_CONVERSATION}
        LIMIT 1
      `)
      .get(r.session_id, r.first_user_hash, r.explicit_key, r.id, r.provider, started);
    return seen !== undefined;
  }

  /**
   * A stored baseline any comparison could use: successful, complete, measured, and not started after
   * the row (two parameters: the row's request start, twice).
   */
  private static readonly BASELINE_ELIGIBLE = `
    AND status_code >= 200 AND status_code < 300
    AND (generation_status IS NULL OR generation_status = 'complete') AND break_kind != 'USAGE_UNAVAILABLE'
    AND NOT (request_started_ms IS NOT NULL AND ? IS NOT NULL AND request_started_ms > ?)`;

  private legacyBaselinePrompt(current: RepriceRow, prevTurnIndex: unknown): { promptTokens: number } | null {
    if (typeof prevTurnIndex !== "number" || !Number.isInteger(prevTurnIndex)) return null;
    if (prevTurnIndex >= Number(current.turn_index)) return null;
    const row = this.db
      .prepare(`
        SELECT usage_json FROM turns
        WHERE session_id = ? AND turn_index = ? AND id != ? AND provider = ?
          ${KvStore.BASELINE_ELIGIBLE}
        ORDER BY id LIMIT 1
      `)
      .get(
        current.session_id, prevTurnIndex, current.id, current.provider, current.request_started_ms ?? null, current.request_started_ms ?? null
      ) as { usage_json: string } | undefined;
    const u = row ? parseLegacyUsage(row.usage_json) : null;
    if (!u || !cacheMeasured(u)) return null;
    const promptTokens = effectivePromptTokens({ ...u, effectivePromptTokens: undefined });
    return promptTokens > 0 ? { promptTokens } : null;
  }

  createSession(meta: { id?: string; label: string; command?: string; healed: boolean; createdAtMs?: number }): SessionSummary {
    const id = meta.id ?? randomUUID().slice(0, 12);
    const createdAtMs = meta.createdAtMs ?? Date.now();
    this.db
      .prepare("INSERT OR IGNORE INTO sessions (id, label, command, healed, created_at_ms) VALUES (?, ?, ?, ?, ?)")
      .run(id, meta.label, meta.command ?? null, meta.healed ? 1 : 0, createdAtMs);

    return {
      id,
      label: meta.label,
      command: meta.command ?? null,
      healed: meta.healed,
      createdAtMs,
      turnCount: 0,
      avgCacheHitRate: null,
      weightedCacheHitRate: null,
      hitRateTurnCount: 0,
      totalCostUsd: null,
      knownCostUsd: null,
      pricedTurnCount: 0,
      localTurnCount: 0,
      unpricedTurnCount: 0,
      unpricedByReason: { unpriced: 0, unmeasured: 0, legacy: 0 },
      priceCoverage: null,
      totalWastedUsd: null,
      knownWastedUsd: null,
      unpricedWasteTurnCount: 0,
      wasteUnknownTurnCount: 0,
      totalWastedTokens: 0,
      totalWastedMs: 0,
      breakCount: 0,
      compactionCount: 0,
      compactionRecacheUsd: 0,
      compactionRecacheTokens: 0,
      compactionRecacheUpperBoundCount: 0,
      cacheReadCostUsd: null,
      cacheWriteCostUsd: null,
      uncachedInputCostUsd: null,
    };
  }

  ensureSession(id: string, label: string, healed = false): void {
    this.db
      .prepare("INSERT OR IGNORE INTO sessions (id, label, command, healed, created_at_ms) VALUES (?, ?, NULL, ?, ?)")
      .run(id, label, healed ? 1 : 0, Date.now());
  }

  recordTurn(
    turn: NewTurn,
    fingerprint?: ConversationFingerprint,
    options?: { storeBody?: boolean; ttl1h?: boolean }
  ): TurnRecord {
    const fp = withoutInjectedKey(
      turn.sessionId,
      turn.provider,
      fingerprint ?? extractConversationFingerprint(turn.provider, Buffer.from(turn.rawRequestBody, "utf8")),
      turn.rawRequestBody,
      keyProvenance(turn.healed, turn.healChanges),
      turn.turnIndex
    );
    // Derived counts are recomputed once from the counters, never trusted from the caller (D05); the
    // same object is priced, persisted, folded into the live aggregate and returned.
    const storedUsage = withEffectivePrompt(turn.usage);
    // Priced at the request start: a scheduled price change that lands mid-request does not apply.
    const costBreakdown = estimateCost(turn.model, storedUsage, 0, {
      provider: turn.provider,
      ttl1h: options?.ttl1h,
      atMs: turn.requestStartedMs ?? turn.timestampMs,
    });
    // A turn recorded without a generation status is complete only on a 2xx response (N04).
    const generationStatus: GenerationStatus =
      turn.generationStatus ?? (turn.statusCode >= 200 && turn.statusCode < 300 ? "complete" : "provider_error");
    const measuredStatus = costStatusFor(turn.model, turn.provider, storedUsage);
    // A failed or unterminated generation carries preliminary counters, so its price is not known
    // (local inference stays a real $0).
    const costStatus: CostStatus =
      generationStatus !== "complete" && measuredStatus !== "local" ? "unmeasured" : measuredStatus;
    const costKnown = isCostAvailable(costStatus);
    const costUsd = costKnown ? (turn.costUsd ?? costBreakdown.costUsd) : null;
    const costUncertainReasons: CostUncertaintyReason[] | undefined =
      costKnown && costBreakdown.uncertainReasons.length > 0 ? [...costBreakdown.uncertainReasons] : undefined;
    const persistBody = options?.storeBody !== false;
    const cacheTtl = turn.cacheTtl !== undefined ? turn.cacheTtl : cacheTtlPolicy(turn.provider, parseObject(turn.rawRequestBody));
    // The per-turn hit rate is the same share of the billed prompt the weighted rate uses, taken
    // from the normalized usage, never the caller's figure (D05). A turn that is not a complete
    // measurement (unavailable counters, a failed generation) has none, whatever the caller sent.
    const billedPrompt = effectivePromptTokens(storedUsage);
    const measuredRate =
      measurementEligible(storedUsage, generationStatus === "complete", turn.diagnosis.kind) && billedPrompt > 0
        ? Math.min(1, Math.max(0, (storedUsage.cacheReadTokens || 0) / billedPrompt))
        : null;
    const rated = { ...turn.diagnosis, cacheHitRate: measuredRate };
    const normalized = normalizeDiagnosis(rated, costStatus, generationStatus === "complete");
    // Privacy mode: excerpts are cut from request text, so they are never written or returned.
    const diagnosis = persistBody ? normalized : redactDiagnosisExcerpts(normalized, "privacy");
    const rawBuf = persistBody ? Buffer.from(turn.rawRequestBody, "utf8") : Buffer.alloc(0);
    const useGz = persistBody && rawBuf.length >= GZIP_MIN_BYTES;
    const storedPlain = !persistBody || useGz ? "" : turn.rawRequestBody;
    const storedGz = useGz ? gzipSync(rawBuf, { level: 1 }) : null;

    this.ensureSession(turn.sessionId, turn.sessionId, turn.healed);
    const stmt = this.db.prepare(`
      INSERT INTO turns (
        session_id, turn_index, timestamp_ms, provider, endpoint, model,
        status_code, latency_ms, healed, heal_changes_json, usage_json,
        cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json,
        raw_request_body, raw_request_body_gz,
        explicit_key, first_user_hash, system_hash, message_count,
        cache_read_cost_usd, cache_write_cost_usd, uncached_input_cost_usd, cost_status,
        response_id, previous_response_id, request_started_ms, body_status,
        cache_ttl_min_ms, cache_ttl_max_ms, generation_status, cost_uncertain, fp_version, history_hashes, cost_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const res = stmt.run(
      turn.sessionId,
      turn.turnIndex,
      turn.timestampMs,
      turn.provider,
      turn.endpoint,
      turn.model,
      turn.statusCode,
      turn.latencyMs,
      turn.healed ? 1 : 0,
      JSON.stringify(turn.healChanges),
      JSON.stringify(storedUsage),
      // The REAL NOT NULL columns hold 0 for an unavailable cost; cost_status says it is not a real $0.
      costUsd ?? 0,
      diagnosis.cacheHitRate ?? 0,
      diagnosis.wastedUsd ?? 0,
      diagnosis.kind,
      JSON.stringify(diagnosis),
      storedPlain,
      storedGz,
      fp.explicitKey,
      fp.firstUserHash,
      fp.systemHash,
      fp.messageCount,
      costKnown ? costBreakdown.cacheReadCostUsd : 0,
      costKnown ? costBreakdown.cacheWriteCostUsd : 0,
      costKnown ? costBreakdown.inputCostUsd : 0,
      costStatus,
      turn.responseId ?? null,
      fp.previousResponseId ?? null,
      turn.requestStartedMs ?? null,
      persistBody ? "stored" : "not_stored",
      // 0/0 records "writes no cache" (e.g. no Anthropic breakpoint); NULL means not known.
      cacheTtl === null ? 0 : (cacheTtl?.minMs ?? null),
      cacheTtl === null ? 0 : (cacheTtl?.maxMs ?? null),
      generationStatus,
      costUncertainReasons ? JSON.stringify(costUncertainReasons) : null,
      FINGERPRINT_VERSION,
      encodeHistory(fp.history),
      COST_VERSION
    );

    const id = Number(res.lastInsertRowid);
    this.foldIntoLiveAggregate(id, turn.sessionId, {
      kind: diagnosis.kind,
      cacheHitRate: diagnosis.cacheHitRate ?? null,
      cacheReadTokens: storedUsage.cacheReadTokens ?? 0,
      totalPromptTokens: effectivePromptTokens(storedUsage),
      costStatus,
      complete: generationStatus === "complete",
      costUsd: costUsd ?? 0,
      cacheReadCostUsd: costKnown ? costBreakdown.cacheReadCostUsd : 0,
      cacheWriteCostUsd: costKnown ? costBreakdown.cacheWriteCostUsd : 0,
      uncachedInputCostUsd: costKnown ? costBreakdown.inputCostUsd : 0,
      wastedUsd: diagnosis.wastedUsd ?? null,
      wastedTokens: typeof diagnosis.wastedTokens === "number" ? diagnosis.wastedTokens : null,
      wastedMs: diagnosis.wastedMs ?? 0,
      recacheUpperBound: diagnosis.compaction?.attribution === "upper_bound",
    });

    return {
      id,
      ...turn,
      usage: storedUsage,
      costUsd,
      costStatus,
      ...(costUncertainReasons ? { costUncertainReasons } : {}),
      diagnosis,
      bodyStatus: persistBody ? "stored" : "not_stored",
      cacheTtl,
      generationStatus,
    };
  }

  /**
   * Atomically selects the baseline turn, runs the caller's builder to produce diagnosis/cost,
   * assigns the next sequential turnIndex, and inserts the turn inside one SQLite transaction.
   *
   * `buildTurn` is called exactly once (F06), with the final baseline (S02). A provisional
   * compaction comparison is resolved before the build with `options.diagnose`, a side-effect free
   * diagnosis of this request against a given baseline (see resolveBaseline). Without it the store
   * cannot judge the candidate, so it uses the ordinary selection: no compaction comparison. A
   * request left without any comparison that way is recorded as not compared (baselineUnreliable,
   * unknown loss), naming the turn it may continue (F01).
   * A possible predecessor (no conversation identity links it, H4) is never the baseline: when the
   * request is structured as an agent's own compaction of it, the built turn gets a note and nothing
   * else (see possiblePredecessorNote).
   */
  recordTurnAtomic(
    sessionId: string,
    provider: ProviderKind,
    fingerprint: ConversationFingerprint,
    buildTurn: (prevTurn: TurnRecord | null, turnIndex: number) => NewTurn,
    options?: {
      storeBody?: boolean;
      ttl1h?: boolean;
      requestStartedMs?: number;
      /** Pure diagnosis of this request against `prevTurn`; must not consume or record anything. */
      diagnose?: (prevTurn: TurnRecord | null) => CacheDiagnosis;
    }
  ): TurnRecord {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const selection = this.selectBaseline(sessionId, provider, fingerprint, {
        startedAtMs: options?.requestStartedMs,
      });
      const { unreliableCandidates } = selection;
      const turnIndex = this.getNextTurnIndex(sessionId);
      // The builder runs once, against the final baseline (S02): a provisional compaction comparison
      // is resolved first with the caller's pure diagnosis, and without one it is not offered.
      const judged = options?.diagnose
        ? judgeCompactionCandidate(selection, options.diagnose)
        : {
            turn: selection.turn,
            // Without the pure diagnosis the candidate is not judged at all (F01, see `unjudged` below).
            rejection: selection.compactionCandidate
              ? candidateRejection(selection.compactionCandidate, "predecessor", openerSentBefore(selection) ? "opener_sent_before" : "not_judged")
              : null,
          };
      const prevTurn = judged.turn;
      let rejection = judged.rejection;
      let note: CompactionFacts | null = null;
      const possible = selection.possiblePredecessor;
      if (possible && prevTurn === selection.turn && !rejection) {
        if (openerSentBefore(selection)) {
          rejection = candidateRejection(possible, "unproven", "opener_sent_before");
        } else if (!options?.diagnose) {
          // Without the pure diagnosis the possible predecessor is not judged either (F01).
          rejection = candidateRejection(possible, "unproven", "not_judged");
        } else {
          const against = options.diagnose(possible);
          note = possiblePredecessorNote(against, possible);
          if (!note) rejection = rejectionFromDiagnosis(against, possible, "unproven");
        }
      }
      let built = buildTurn(prevTurn, turnIndex);
      if (rejection) built = { ...built, diagnosis: { ...built.diagnosis, compactionCandidateRejected: rejection } };
      // A truncated search is recorded whatever the diagnosis (R10).
      if (selection.searchTruncated) built = { ...built, diagnosis: { ...built.diagnosis, baselineSearchTruncated: true } };
      if (unreliableCandidates !== null && prevTurn === null && built.diagnosis.kind === "FIRST_TURN") {
        // Not compared with anything, so the loss is unknown, not a measured $0 (R10).
        built = {
          ...built,
          diagnosis: {
            ...built.diagnosis,
            baselineUnreliable: true,
            wastedUsd: null,
            summary: selection.searchTruncated
              ? `No reliable comparison: more than ${unreliableCandidates} earlier requests in this session start the same ` +
                "conversation, the search stopped at its bound, and none of those read is a proven parent of this request."
              : selection.parentMissing === true
                ? PARENT_MISSING_SUMMARY
              : selection.openerSeenBefore === true
                ? OPENER_SEEN_SUMMARY
                : unreliableCandidates === 0
                ? "No reliable comparison: this request carries earlier history, but no earlier request in this session is " +
                  "a proven parent of it, so its cache use is not compared with another conversation's."
                : `No reliable comparison: ${unreliableCandidates} earlier requests in this session start the same ` +
                  "conversation, and none of their histories is a prefix of this request, so none is a proven parent.",
          },
        };
      }
      if (note) built = withPossiblePredecessor(built, note, selection.possibleUnproven ?? "no_identity");
      // A candidate the store could not judge (F01: no pure diagnosis; R05: the candidate's body or
      // this turn's usage is not available). A request with no other comparison is then recorded as
      // not compared, with the turn it may continue named and an unknown loss: never as a first turn
      // with a measured $0.
      if (rejection?.reason === "not_judged" && prevTurn === null && built.diagnosis.kind === "FIRST_TURN") {
        const why = options?.diagnose
          ? "that could not be judged (the earlier request's body is not available for a comparison)"
          : "it was recorded without a diagnosis that could judge that (recordTurnAtomic without options.diagnose)";
        built = {
          ...built,
          diagnosis: {
            ...built.diagnosis,
            baselineUnreliable: true,
            wastedUsd: null,
            summary:
              `No reliable comparison: this request may continue turn #${rejection.candidateTurnIndex} after a context compaction, but ` +
              `${why}, so it is not compared with that turn and no loss is counted: a loss, if there was one, is unmeasured.`,
          },
        };
      }
      const saved = this.recordTurn(built, fingerprint, options);
      this.db.exec("COMMIT");
      return saved;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error if transaction already closed
      }
      // A turn folded into the live aggregate before the rollback never landed.
      this.liveAggregates.delete(sessionId);
      throw err;
    }
  }

  /**
   * Pick the earlier turn this request should be compared with. Rules, in order:
   *
   * 0. Candidates: same session and provider, successful (2xx) and with measured usage, complete,
   *    and whose request started strictly before this one (`startedAtMs`), newest request start
   *    first, so overlapping requests are compared in the order they were sent, not the order they
   *    finished, and a request started in the same millisecond is never a parent.
   * 1. A Responses API continuation (`previous_response_id`) is compared with the turn whose
   *    response has that ID, and with nothing else: an unknown parent is not guessed from another
   *    chain.
   * 2. Otherwise only turns with the same key qualify (see ConversationFingerprint.explicitKey;
   *    null-safe: a keyed request never matches another key's or an unkeyed turn, and back). The key
   *    kvdiff injects is never one: the caller passes the fingerprint without it (the proxy compares
   *    the request's raw member with the key it injected), and the stored row drops it on the
   *    turn's own heal record (see keyInjected).
   * 3. Same first user message, no more messages than this request. With one such turn it is the
   *    baseline. With several (concurrent subagents and helpers often share an opener), see
   *    chooseAncestor(): a proven ancestor, or no reliable comparison at all, never the newest guess.
   * 4. A request whose history is shaped like a compaction of the newest turn with the same system
   *    prompt and the same key (fewer messages, most of that turn's history gone) also gets that
   *    turn as a provisional compaction comparison, when the key is a conversation identity (a
   *    recognized session, see identifiesConversation) and the recent turns with this system prompt
   *    form one chain ("predecessor"; see compactionPredecessor()), even when a shorter proven
   *    ancestor was found (R03). It is kept only when the request is an agent's continuation of that
   *    conversation (see keepsCompactionComparison) and no earlier turn starts with this request's
   *    first message (see openerSentBefore, R10); otherwise the ordinary result stands (D01).
   *    Under a cache-routing key, no key, or interleaved traffic nothing links a rewritten history
   *    to a conversation (H4): that turn is only a `possiblePredecessor`, never a comparison.
   * 5. Nothing else: a system prompt shared with another conversation proves nothing (H4). A request
   *    that carries history with no proven parent gets no reliable comparison (unreliableCandidates
   *    0); a single-message request with a new opener is a fresh conversation.
   *
   * The returned turn carries `baselineRelation` (see BaselineRelation), so the diagnosis knows how
   * much the comparison is worth: only a proven predecessor can be an expected compaction.
   * findBaselineTurn() resolves the provisional comparison the same way recordTurnAtomic() does
   * when given the request's pure diagnosis (`opts.diagnose`); without one it returns the ordinary
   * selection only (D01). selectBaseline() exposes both.
   */
  findBaselineTurn(
    sessionId: string,
    provider: ProviderKind,
    fp: ConversationFingerprint,
    opts: { startedAtMs?: number; diagnose?: (prevTurn: TurnRecord | null) => CacheDiagnosis } = {}
  ): TurnRecord | null {
    const sel = this.selectBaseline(sessionId, provider, fp, { startedAtMs: opts.startedAtMs });
    return opts.diagnose ? resolveBaseline(sel, opts.diagnose) : sel.turn;
  }

  /**
   * The ordinary baseline with the reason one was withheld (`unreliableCandidates`: the number of
   * earlier turns sharing the opener when none could be proven an ancestor of this request, or the
   * bounded search was truncated, `searchTruncated`), the provisional compaction comparison of
   * rule 4 (`compactionCandidate`, relation "predecessor") and, when there is none, the turn the
   * request may be a compaction of without proof that it continues its conversation
   * (`possiblePredecessor`, relation "unproven": material for a note, never a baseline).
   */
  selectBaseline(
    sessionId: string,
    provider: ProviderKind,
    fp: ConversationFingerprint,
    opts: { startedAtMs?: number } = {}
  ): {
    turn: TurnRecord | null;
    unreliableCandidates: number | null;
    compactionCandidate: TurnRecord | null;
    possiblePredecessor: TurnRecord | null;
    /** Why possiblePredecessor is not a proven predecessor (B8-05). */
    possibleUnproven?: UnprovenPredecessor;
    /** The opener search stopped at its bound with candidates left unread (R10). */
    searchTruncated: boolean;
    /**
     * An earlier turn, however long, already opened with this request's first message (R13, Neon
     * T04). Set when the opener search, which reads shorter turns only, found nothing.
     */
    openerSeenBefore?: boolean;
    /** The request names a parent response (previous_response_id) no recorded turn produced (U08). */
    parentMissing?: boolean;
  } {
    const startedBefore = opts.startedAtMs !== undefined ? `AND ${STARTED} < ?` : "";
    const startParams: number[] = opts.startedAtMs !== undefined ? [opts.startedAtMs] : [];
    const eligible = `
      AND provider = ? AND status_code >= 200 AND status_code < 300
      AND break_kind != 'USAGE_UNAVAILABLE'
      AND (generation_status IS NULL OR generation_status = 'complete')
    `;
    const filters = `${eligible} ${startedBefore}`;
    const order = `ORDER BY ${STARTED} DESC, id DESC`;
    const byId = (id: number): TurnRecord | null => {
      const row = this.db
        .prepare(`SELECT ${TURN_COLUMNS}, raw_request_body, raw_request_body_gz FROM turns WHERE id = ?`)
        .get(id) as unknown as RawTurnRow | undefined;
      return row ? hydrateTurn(row) : null;
    };
    let compactionCandidate: TurnRecord | null = null;
    let possiblePredecessor: TurnRecord | null = null;
    let possibleUnproven: UnprovenPredecessor | undefined;
    let truncated = false;
    const found = (turn: TurnRecord | null, relation: BaselineRelation) => ({
      turn: turn ? { ...turn, baselineRelation: relation } : null,
      unreliableCandidates: null,
      compactionCandidate,
      possiblePredecessor,
      ...(possibleUnproven ? { possibleUnproven } : {}),
      searchTruncated: truncated,
    });

    if (fp.previousResponseId) {
      // The explicit parent is proof of ancestry, whatever the millisecond ordering says (a fast local
      // parent and its continuation can share a start millisecond).
      const row = this.db
        .prepare(`SELECT id FROM turns WHERE session_id = ? AND response_id = ? ${eligible} ${order} LIMIT 1`)
        .get(sessionId, fp.previousResponseId, provider) as { id: number } | undefined;
      const parent = row ? byId(Number(row.id)) : null;
      // Neon U08: a named parent no recorded turn produced leaves no reliable comparison, never a
      // first turn: the request continues a conversation kvdiff cannot see.
      return parent ? found(parent, "ancestor") : { ...found(null, "ancestor"), unreliableCandidates: 0, parentMissing: true };
    }


    if (fp.firstUserHash) {
      // Newest first, a page at a time (R10). The search stops early only when a proven ancestor read
      // so far is as long as any unread candidate can be (nothing older can change the choice, see
      // chooseAncestor, Neon V02); otherwise every candidate is read, since an older one can be a
      // longer ancestor or a closer edit. The search is bounded: one that ends at the bound gives no
      // comparison at all (searchTruncated), never a claim that none exists.
      const page = this.db.prepare(`
          SELECT id, history_hashes, ${STARTED} AS started FROM turns
          WHERE session_id = ? AND first_user_hash = ? AND explicit_key IS ? AND message_count <= ? ${filters}
            AND (? IS NULL OR ${STARTED} < ? OR (${STARTED} = ? AND id < ?))
          ${order} LIMIT ${ANCESTRY_CANDIDATES}
        `);
      const candidates: AncestryCandidate[] = [];
      let cursor: { started: number; id: number } | null = null;
      const readPage = (): AncestryCandidate[] =>
        (page.all(
          sessionId, fp.firstUserHash, fp.explicitKey, fp.messageCount, provider, ...startParams,
          cursor?.started ?? null, cursor?.started ?? null, cursor?.started ?? null, cursor?.id ?? null
        ) as Array<{ id: number; history_hashes: string | null; started: number }>).map((r) => ({
          id: Number(r.id),
          history_hashes: r.history_hashes,
          started: Number(r.started),
        }));
      // Neon V02: an unread (older) candidate that could hold a longer history than `length`. Only
      // such a turn can be a longer ancestor or share more than `length` messages with this request.
      const longerUnread = (length: number): boolean => {
        if (cursor === null) return true;
        const after = `AND (${STARTED} < ? OR (${STARTED} = ? AND id < ?))`;
        const at = [cursor.started, cursor.started, cursor.id];
        if (fp.history?.kind === "prompt") {
          // A raw-text prompt's stored length is in its proof (p1:<length>:<hash>).
          return Boolean(
            this.db
              .prepare(`SELECT 1 AS hit FROM turns WHERE session_id = ? AND first_user_hash = ? AND explicit_key IS ? ${filters} ${after}
                  AND history_hashes LIKE 'p1:%' AND CAST(substr(history_hashes, 4) AS INTEGER) > ? LIMIT 1`)
              .get(sessionId, fp.firstUserHash, fp.explicitKey, provider, ...startParams, ...at, length)
          );
        }
        // A message history holds one hash per message, so its length is the turn's message count.
        return Boolean(
          this.db
            .prepare(`SELECT 1 AS hit FROM turns WHERE session_id = ? AND first_user_hash = ? AND explicit_key IS ?
                AND message_count > ? AND message_count <= ? ${filters} ${after} LIMIT 1`)
            .get(sessionId, fp.firstUserHash, fp.explicitKey, length, fp.messageCount, provider, ...startParams, ...at)
        );
      };
      // The candidates read decide the choice: a proven ancestor among them is as long as any unread
      // turn can be (chooseAncestor prefers the longest, and the newest of equal ones, which is read).
      let best: number | null = null;
      const decided = (rows: AncestryCandidate[]): boolean => {
        const longest = longestAncestor(rows, fp);
        if (longest !== null && (best === null || longest > best)) best = longest;
        return best !== null && !longerUnread(best);
      };
      for (let pages = 0; ; pages++) {
        if (pages === ANCESTRY_MAX_PAGES) {
          // At the bound, one more read tells an exhausted search from a truncated one (R10).
          truncated = readPage().length > 0;
          break;
        }
        const rows = readPage();
        candidates.push(...rows);
        if (rows.length < ANCESTRY_CANDIDATES) break;
        const last: AncestryCandidate = rows[rows.length - 1];
        cursor = { started: Number(last.started), id: last.id };
        if (decided(rows)) break;
      }
      const chosen = candidates.length > 0 ? chooseAncestor(candidates, fp) : null;
      // A compaction keeps the opener (Codex keeps its context items) but is longer before than after,
      // so its predecessor is never among the candidates above; a shorter proven ancestor (an earlier
      // turn of the same conversation) must not hide it (R03).
      const pick = this.compactionPredecessor(sessionId, provider, fp, filters, startParams);
      if (pick && pick.id !== chosen?.id) {
        const t = byId(pick.id);
        if (t && pick.relation === "predecessor") compactionCandidate = { ...t, baselineRelation: "predecessor" };
        else if (t) {
          possiblePredecessor = { ...t, baselineRelation: "unproven" };
          possibleUnproven = pick.unproven;
        }
      }
      if (candidates.length > 0) {
        // Behind a truncated search the turns read are not all the candidates: an unseen stronger
        // ancestor or closer edit may exist, so nothing read is a reliable comparison (R10). A search
        // the candidates read had decided stopped before the bound and is not truncated.
        if (chosen === null || truncated) {
          return {
            turn: null, unreliableCandidates: candidates.length, compactionCandidate, possiblePredecessor,
            ...(possibleUnproven ? { possibleUnproven } : {}), searchTruncated: truncated,
          };
        }
        return found(byId(chosen.id), chosen.relation);
      }
      // The opener search reads only turns no longer than this request. An earlier turn of any length
      // that opened with this message rules out a fresh compaction (its summary is new, R13), and it
      // makes this request no first turn, even as a single message and with nothing shaped like a
      // compaction: with no comparison its loss is unknown, never a measured $0 (Astra B9-02, Neon T04).
      const seen = this.db
        .prepare(`SELECT 1 AS seen FROM turns WHERE session_id = ? AND first_user_hash = ? AND explicit_key IS ? ${filters} LIMIT 1`)
        .get(sessionId, fp.firstUserHash, fp.explicitKey, provider, ...startParams);
      if (seen) {
        return {
          turn: null, unreliableCandidates: 0, compactionCandidate, possiblePredecessor,
          ...(possibleUnproven ? { possibleUnproven } : {}), searchTruncated: false, openerSeenBefore: true,
        };
      }
    }

    // Only a proven ancestor is a comparison (H4): a request that carries history no earlier turn is
    // proven a parent of gets no reliable comparison, never the newest turn with its system prompt.
    return {
      turn: null, unreliableCandidates: fp.messageCount > 1 ? 0 : null, compactionCandidate, possiblePredecessor,
      ...(possibleUnproven ? { possibleUnproven } : {}), searchTruncated: false,
    };
  }

  /**
   * The turn a request that looks like a context compaction may continue: the newest eligible turn
   * with the same system prompt (or, like this request, none: N25) and key, when its history is
   * longer than this request and most of it is gone here (its stored history hashes against this
   * request's: fewer messages and at least two of them no longer in front). It is the proven
   * "predecessor" only when the key is a conversation identity (H4: a cache-routing key or no key
   * links nothing) and the turn before it with the same system prompt is its ancestor or the turn it
   * compacted, so the recent traffic with this system prompt is one conversation; otherwise the
   * relation is "unproven" and the turn is never a baseline. Rows without comparable history are
   * never used.
   */
  private compactionPredecessor(
    sessionId: string,
    provider: ProviderKind,
    fp: ConversationFingerprint,
    filters: string,
    startParams: number[]
  ): { id: number; relation: BaselineRelation; unproven?: UnprovenPredecessor } | null {
    if (!fp.history || fp.history.kind !== "messages" || fp.messageCount < 1) return null;
    const rows = this.db
      .prepare(`
        SELECT id, turn_index, message_count, history_hashes, break_kind,
          CASE WHEN json_valid(diagnosis_json) THEN json_extract(diagnosis_json, '$.prevTurnIndex') END AS prev_turn_index,
          CASE WHEN json_valid(diagnosis_json) THEN json_extract(diagnosis_json, '$.compaction') END AS compaction_json
        FROM turns
        WHERE session_id = ? AND system_hash IS ? AND explicit_key IS ? ${filters}
        ORDER BY ${STARTED} DESC, id DESC LIMIT 2
      `)
      .all(sessionId, fp.systemHash, fp.explicitKey, provider, ...startParams) as Array<{
      id: number;
      turn_index: number;
      message_count: number;
      history_hashes: string | null;
      break_kind: string;
      prev_turn_index: number | null;
      compaction_json: string | null;
    }>;
    const p = rows[0];
    if (!p || Number(p.message_count) <= fp.messageCount) return null;
    const cmp = compareHistory(p.history_hashes, fp.history);
    if (!cmp || cmp.ancestor || cmp.length - cmp.shared < 2) return null;
    const q = rows[1];
    const oneChain =
      q === undefined ||
      (q.history_hashes !== null && p.history_hashes !== null && p.history_hashes.startsWith(q.history_hashes)) ||
      // A compaction of q that kept q as its comparison is a link too (a second compaction in one
      // conversation), confirmed or not (see keepsCompactionComparison).
      (p.prev_turn_index !== null && Number(p.prev_turn_index) === Number(q.turn_index) && compactionLink(p.break_kind, p.compaction_json));
    // A rewritten history proves nothing about ancestry: only a conversation identity links a
    // compaction to the conversation it continues (H4).
    const identity = identifiesConversation(fp.explicitKey);
    if (oneChain && identity) return { id: Number(p.id), relation: "predecessor" };
    return { id: Number(p.id), relation: "unproven", unproven: identity ? "divergent" : "no_identity" };
  }

  /** The query plan of the opener lookup (rule 3), for checking it stays on an index. */
  explainBaselineQuery(): string {
    const rows = this.db
      .prepare(`
        EXPLAIN QUERY PLAN SELECT id, history_hashes FROM turns
        WHERE session_id = ? AND first_user_hash = ? AND explicit_key IS ? AND message_count <= ?
          AND provider = ? AND status_code >= 200 AND status_code < 300
          AND break_kind != 'USAGE_UNAVAILABLE' AND ${STARTED} < ?
          AND (generation_status IS NULL OR generation_status = 'complete')
        ORDER BY ${STARTED} DESC, id DESC LIMIT ${ANCESTRY_CANDIDATES}
      `)
      .all("s", "h", null, 1, "openai", 0) as Array<{ detail: string }>;
    return rows.map((r) => r.detail).join("\n");
  }

  /** Session summary from a full aggregation over the session's turns. */
  getSessionSummary(sessionId: string): SessionSummary | null {
    const agg = this.loadAggregate(sessionId);
    return agg ? hydrateSessionSummary(agg.row) : null;
  }

  /**
   * The same summary as getSessionSummary, kept incrementally for live views: the first call
   * aggregates once, then every turn this store records is folded in. Turns another connection
   * wrote (detected by row id) trigger one fresh aggregation.
   */
  getLiveSessionSummary(sessionId: string): SessionSummary | null {
    // PRAGMA data_version changes when another connection commits anything (a delete, a prune, an
    // edit), which a new-row check cannot see; every cached aggregate is then rebuilt on demand.
    const dataVersion = Number((this.db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version);
    if (dataVersion !== this.dataVersion) {
      this.liveAggregates.clear();
      this.dataVersion = dataVersion;
    }
    let agg = this.liveAggregates.get(sessionId);
    if (agg) {
      // `+session_id` keeps SQLite on the rowid range (new rows only) instead of the session index.
      const newer = this.db.prepare("SELECT 1 AS x FROM turns WHERE id > ? AND +session_id = ? LIMIT 1").get(agg.lastId, sessionId);
      if (newer) agg = undefined;
    }
    if (!agg) {
      const loaded = this.loadAggregate(sessionId);
      if (!loaded) return null;
      this.liveAggregates.set(sessionId, loaded);
      agg = loaded;
    }
    return hydrateSessionSummary(agg.row);
  }

  private loadAggregate(sessionId: string): LiveAggregate | null {
    const row = this.db
      .prepare(`
        SELECT
          s.id,
          s.label,
          s.command,
          s.healed,
          s.created_at_ms,
          ${TURN_AGGREGATE_COLUMNS},
          SUM(CASE WHEN ${BREAK_TURN} THEN 1 ELSE 0 END) AS break_count,
          SUM(CASE WHEN ${HIT_RATE_TURN} THEN t.cache_hit_rate ELSE 0 END) AS hit_rate_sum,
          COALESCE(MAX(t.id), 0) AS last_id
        FROM sessions s
        LEFT JOIN turns t ON t.session_id = s.id
        WHERE s.id = ?
        GROUP BY s.id
      `)
      .get(sessionId) as unknown as (RawSessionAggRow & { hit_rate_sum: number | null; last_id: number }) | undefined;
    if (!row) return null;
    const { hit_rate_sum, last_id, ...agg } = row;
    return { row: agg, hitRateSum: Number(hit_rate_sum ?? 0), lastId: Number(last_id) };
  }

  /** Fold a just-inserted turn into its session's live aggregate, mirroring TURN_AGGREGATE_COLUMNS. */
  private foldIntoLiveAggregate(id: number, sessionId: string, t: FoldedTurn): void {
    const agg = this.liveAggregates.get(sessionId);
    if (!agg) return;
    const gap = this.db
      .prepare("SELECT 1 AS x FROM turns WHERE id > ? AND id < ? AND +session_id = ? LIMIT 1")
      .get(agg.lastId, id, sessionId);
    if (gap) {
      // Another connection wrote turns in between: aggregate afresh on the next read.
      this.liveAggregates.delete(sessionId);
      return;
    }
    foldTurn(agg, t);
    agg.lastId = id;
  }

  listSessions(): SessionSummary[] {
    const rows = this.db
      .prepare(`
        SELECT
          s.id,
          s.label,
          s.command,
          s.healed,
          s.created_at_ms,
          ${TURN_AGGREGATE_COLUMNS},
          SUM(CASE WHEN ${BREAK_TURN} THEN 1 ELSE 0 END) AS break_count
        FROM sessions s
        LEFT JOIN turns t ON t.session_id = s.id
        GROUP BY s.id
        ORDER BY s.created_at_ms DESC
      `)
      .all() as unknown as RawSessionAggRow[];

    return rows.map(hydrateSessionSummary);
  }

  /**
   * A session's summary and its turns read in one database snapshot (Astra 8A03): the turns are
   * exactly the rows the summary counts, whatever another process records or prunes meanwhile.
   */
  getSessionSnapshot(sessionId: string): { summary: SessionSummary | null; turns: TurnSummary[] } {
    let snapshot: { summary: SessionSummary | null; turns: TurnSummary[] } = { summary: null, turns: [] };
    this.inTransaction(() => {
      const turns = this.getSessionTurnSummaries(sessionId);
      snapshot = { summary: this.getSessionSummary(sessionId), turns };
    });
    return snapshot;
  }

  getSessionTurnSummaries(sessionId: string): TurnSummary[] {
    const rows = this.db
      .prepare(`
        SELECT
          ${TURN_COLUMNS}
        FROM turns
        WHERE session_id = ?
        ORDER BY turn_index ASC, id ASC
      `)
      .all(sessionId) as unknown as RawTurnSummaryRow[];

    return rows.map(hydrateTurnSummary);
  }

  getSessionTurns(sessionId: string): TurnRecord[] {
    const rows = this.db
      .prepare(`
        SELECT
          ${TURN_COLUMNS}, raw_request_body, raw_request_body_gz
        FROM turns
        WHERE session_id = ?
        ORDER BY turn_index ASC, id ASC
      `)
      .all(sessionId) as unknown as RawTurnRow[];

    return rows.map(hydrateTurn);
  }

  getLastTurn(sessionId: string, model?: string): TurnRecord | null {
    const row = model
      ? (this.db
          .prepare(`
            SELECT
              ${TURN_COLUMNS}, raw_request_body, raw_request_body_gz
            FROM turns
            WHERE session_id = ? AND model = ? AND status_code >= 200 AND status_code < 300
            ORDER BY turn_index DESC, id DESC
            LIMIT 1
          `)
          .get(sessionId, model) as unknown as RawTurnRow | undefined)
      : (this.db
          .prepare(`
            SELECT
              ${TURN_COLUMNS}, raw_request_body, raw_request_body_gz
            FROM turns
            WHERE session_id = ?
            ORDER BY turn_index DESC, id DESC
            LIMIT 1
          `)
          .get(sessionId) as unknown as RawTurnRow | undefined);

    return row ? hydrateTurn(row) : null;
  }

  /**
   * Delete sessions (and their turns) whose latest activity is before `cutoffMs`.
   * Latest activity is the newest of the session's creation time and its newest turn timestamp,
   * so an old session that recorded a turn recently is kept in full. With `dryRun`, nothing is
   * changed and the result lists exactly what a real run would delete.
   */
  pruneSessionsOlderThan(cutoffMs: number, opts: { dryRun?: boolean } = {}): PruneSessionsResult {
    const dryRun = opts.dryRun === true;
    this.liveAggregates.clear();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare(`
          SELECT s.id AS session_id,
                 COUNT(t.id) AS turn_count,
                 max(s.created_at_ms, COALESCE(MAX(t.timestamp_ms), s.created_at_ms)) AS last_activity_ms
          FROM sessions s
          LEFT JOIN turns t ON t.session_id = s.id
          GROUP BY s.id
          HAVING last_activity_ms < ?
          ORDER BY last_activity_ms ASC, s.id ASC
        `)
        .all(cutoffMs) as Array<{ session_id: string; turn_count: number; last_activity_ms: number }>;
      const sessions = rows.map((r) => ({
        sessionId: r.session_id,
        turnCount: Number(r.turn_count),
        lastActivityMs: Number(r.last_activity_ms),
      }));
      let sessionsDeleted = sessions.length;
      let turnsDeleted = sessions.reduce((n, s) => n + s.turnCount, 0);
      if (!dryRun && sessions.length > 0) {
        const ids = JSON.stringify(sessions.map((s) => s.sessionId));
        const turnsRes = this.db
          .prepare("DELETE FROM turns WHERE session_id IN (SELECT value FROM json_each(?))")
          .run(ids);
        const sessRes = this.db.prepare("DELETE FROM sessions WHERE id IN (SELECT value FROM json_each(?))").run(ids);
        turnsDeleted = Number(turnsRes.changes ?? 0);
        sessionsDeleted = Number(sessRes.changes ?? 0);
      }
      this.db.exec(dryRun ? "ROLLBACK" : "COMMIT");
      return { dryRun, sessionsDeleted, turnsDeleted, sessions };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * Clear stored raw request bodies while preserving turn metadata, usage, diagnoses and metrics.
   * Only turns that still hold a body are ranked, so body-less (privacy-mode or already pruned) turns
   * never count toward `keepPerSession`. A body is cleared only when it is outside the newest
   * `keepPerSession` stored bodies of its session AND, if `cutoffMs` is given, its turn timestamp is
   * before `cutoffMs`. With `dryRun`, nothing is changed and the exact turns are listed.
   *
   * Diagnosis excerpts are cut from two bodies (the turn's own and its baseline's). After the bodies
   * are cleared, every excerpt with a source body that is no longer stored is cleared too, which
   * also scrubs excerpts left in body-less rows by older privacy-mode versions.
   */
  pruneBodies(opts: { keepPerSession: number; cutoffMs?: number; dryRun?: boolean }): PruneBodiesResult {
    const dryRun = opts.dryRun === true;
    const keep = Math.max(0, Math.floor(opts.keepPerSession));
    const cutoff = opts.cutoffMs ?? null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare(`
          SELECT id, session_id, turn_index FROM (
            SELECT id, session_id, turn_index, timestamp_ms,
                   ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY turn_index DESC, id DESC) AS rn
            FROM turns
            WHERE length(raw_request_body) > 0 OR COALESCE(length(raw_request_body_gz), 0) > 0
          )
          WHERE rn > ? AND (? IS NULL OR timestamp_ms < ?)
          ORDER BY session_id ASC, turn_index ASC, id ASC
        `)
        .all(keep, cutoff, cutoff) as Array<{ id: number; session_id: string; turn_index: number }>;

      const bySession = new Map<string, number[]>();
      for (const r of rows) {
        const list = bySession.get(r.session_id) ?? [];
        list.push(Number(r.turn_index));
        bySession.set(r.session_id, list);
      }
      let bodiesCleared = rows.length;
      // Dry runs execute the same statements inside the transaction and roll back, so the counts are exact.
      if (rows.length > 0) {
        const res = this.db
          .prepare(
            "UPDATE turns SET raw_request_body = '', raw_request_body_gz = NULL, body_status = 'pruned' WHERE id IN (SELECT value FROM json_each(?))"
          )
          .run(JSON.stringify(rows.map((r) => Number(r.id))));
        bodiesCleared = Number(res.changes ?? 0);
      }
      const excerptRows = rows.length > 0 ? this.clearExcerptsFrom(rows.map((r) => Number(r.id))) : [];
      this.db.exec(dryRun ? "ROLLBACK" : "COMMIT");
      return {
        dryRun,
        bodiesCleared,
        excerptsCleared: excerptRows.length,
        sessions: [...bySession].map(([sessionId, turnIndexes]) => ({ sessionId, turnIndexes })),
        excerptTurns: groupTurns(excerptRows),
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * Clear the excerpts cut from the bodies of `ids`: those turns' own excerpts, the excerpts of
   * turns diagnosed against one of them, and unverified excerpts (no recorded baseline, see
   * EXCERPT_UNVERIFIED_JSON, excerpt_unverified) of other turns in the same session (turn order
   * need not follow request order, so any of them may be the source). Returns the turns changed.
   */
  private clearExcerptsFrom(ids: number[]): Array<{ session_id: string; turn_index: number }> {
    return this.db
      .prepare(`
        WITH cleared(id) AS (SELECT value FROM json_each(?))
        UPDATE turns SET diagnosis_json = ${EXCERPTS_PRUNED}, excerpt_unverified = NULL
        WHERE ${HAS_EXCERPT}
          AND (
            id IN (SELECT id FROM cleared)
            OR EXISTS (
              SELECT 1 FROM turns b JOIN cleared c ON c.id = b.id
              WHERE b.session_id = turns.session_id
                AND b.turn_index = json_extract(turns.diagnosis_json, '$.prevTurnIndex')
            )
            OR (
              (turns.excerpt_unverified = 1 OR ${EXCERPT_UNVERIFIED_JSON})
              AND EXISTS (
                SELECT 1 FROM turns b JOIN cleared c ON c.id = b.id
                WHERE b.session_id = turns.session_id AND b.id != turns.id
              )
            )
          )
        RETURNING session_id, turn_index
      `)
      .all(JSON.stringify(ids)) as Array<{ session_id: string; turn_index: number }>;
  }

  /**
   * Rows an older build wrote (cost_version NULL) whose diagnosis or usage is not a JSON object
   * (malformed text, null, an array) would make every json_extract over the table fail, so one bad
   * row could keep the whole database from opening (R07). Their diagnosis is replaced by an UNKNOWN
   * one with no loss figure and no excerpts; unreadable usage makes the turn unmeasured. Runs first.
   */
  private quarantineUnreadableRows(): void {
    const notObject = (col: string) => `(CASE WHEN json_valid(${col}) THEN json_type(${col}) ELSE 'invalid' END) != 'object'`;
    this.db
      .prepare(`
        UPDATE turns SET diagnosis_json = ?, break_kind = 'UNKNOWN', wasted_usd = 0
        WHERE cost_version IS NULL AND ${notObject("diagnosis_json")}
      `)
      .run(JSON.stringify(UNREADABLE_DIAGNOSIS));
    // Unreadable usage is no measurement (D03): the turn is USAGE_UNAVAILABLE everywhere (indexed kind,
    // diagnosis, money, hit rate), so it is never a break or a comparison baseline. What the older build
    // diagnosed is kept beside it for reference. Usage that says it is unavailable (an earlier
    // quarantine, or a build that kept the old kind) gets the same treatment, so the pass is a fixed point.
    const unavailable = `(CASE WHEN json_valid(usage_json) AND json_type(usage_json) = 'object'
      THEN json_extract(usage_json, '$.usageAvailable') END) = 0`;
    this.db
      .prepare(`
        UPDATE turns SET usage_json = CASE WHEN ${notObject("usage_json")} THEN '{"usageAvailable":false}' ELSE usage_json END,
          cost_status = CASE WHEN cost_status = 'local' THEN 'local' ELSE 'unmeasured' END, cost_usd = 0,
          break_kind = 'USAGE_UNAVAILABLE', wasted_usd = 0, cache_hit_rate = 0,
          diagnosis_json = json_remove(
            json_set(diagnosis_json,
              '$.quarantinedKind', COALESCE(json_extract(diagnosis_json, '$.quarantinedKind'), json_extract(diagnosis_json, '$.kind')),
              '$.quarantinedSummary', COALESCE(json_extract(diagnosis_json, '$.quarantinedSummary'), json_extract(diagnosis_json, '$.summary'), ''),
              '$.kind', 'USAGE_UNAVAILABLE',
              '$.summary', CASE WHEN ${notObject("usage_json")} THEN ? ELSE ? END,
              '$.wastedUsd', json('null'),
              '$.cacheHitRate', json('null')),
            '$.wastedTokens', '$.wastedMs', '$.compaction')
        WHERE cost_version IS NULL AND (${notObject("usage_json")} OR (${unavailable} AND break_kind != 'USAGE_UNAVAILABLE'))
      `)
      .run(
        "The usage an earlier kvdiff build stored for this turn could not be read, so its cache use and cost are unmeasured.",
        "No usage was measured for this turn, so its cache use and cost are unmeasured."
      );
  }

  /** Excerpts cut from a body that is no longer stored: the turn's own, its baseline's, or (no baseline recorded) any in the session. */
  private static readonly SOURCE_BODY_GONE = `(
    ${NO_BODY("turns")}
    OR EXISTS (
      SELECT 1 FROM turns b
      WHERE b.session_id = turns.session_id
        AND b.turn_index = json_extract(turns.diagnosis_json, '$.prevTurnIndex')
        AND ${NO_BODY("b")}
    )
    OR (
      ${NO_BASELINE}
      AND EXISTS (SELECT 1 FROM turns b INDEXED BY idx_turns_no_body WHERE b.session_id = turns.session_id AND ${NO_BODY("b")})
    )
  )`;

  /**
   * One pass over every row, once per database (user_version below SCHEMA_VERSION): excerpts whose source body is
   * already gone are cleared, and the remaining diagnoses without a recorded baseline are marked
   * unverified (JSON marker and indexed column), whichever build settled them (H5).
   */
  private backfillExcerptProvenance(): void {
    this.db.exec(`
      UPDATE turns SET diagnosis_json = ${EXCERPTS_PRUNED}, excerpt_unverified = NULL
      WHERE ${HAS_EXCERPT} AND ${KvStore.SOURCE_BODY_GONE};
      UPDATE turns SET diagnosis_json = json_set(diagnosis_json, '$.excerptProvenance', 'unverified'), excerpt_unverified = 1
      WHERE ${HAS_EXCERPT} AND (${NO_BASELINE} OR ${EXCERPT_UNVERIFIED_JSON});
    `);
  }

  /**
   * Every open, on indexes only (D06):
   * - rows an older build wrote since (fp_version NULL) lose excerpts whose source body is gone, and
   *   the rest of those without a recorded baseline are marked unverified;
   * - unverified excerpts in a session where any body is no longer stored (an older build pruned it)
   *   are cleared; unverified rows without excerpts are unmarked, so the index stays small.
   * Runs before the fingerprint pass marks the older rows.
   */
  private scrubOlderRowsExcerpts(): void {
    this.db.exec(`
      UPDATE turns SET diagnosis_json = ${EXCERPTS_PRUNED}, excerpt_unverified = NULL
      WHERE turns.fp_version IS NULL AND ${HAS_EXCERPT} AND ${KvStore.SOURCE_BODY_GONE};
      UPDATE turns SET diagnosis_json = json_set(diagnosis_json, '$.excerptProvenance', 'unverified'), excerpt_unverified = 1
      WHERE turns.fp_version IS NULL AND ${HAS_EXCERPT} AND ${NO_BASELINE};
      ${KvStore.UNVERIFIED_SCRUB};
      UPDATE turns SET excerpt_unverified = NULL WHERE excerpt_unverified = 1 AND NOT ${HAS_EXCERPT};
    `);
  }

  private static readonly UNVERIFIED_SCRUB = `
      UPDATE turns SET diagnosis_json = ${EXCERPTS_PRUNED}, excerpt_unverified = NULL
      WHERE excerpt_unverified = 1
        AND EXISTS (SELECT 1 FROM turns b INDEXED BY idx_turns_no_body WHERE b.session_id = turns.session_id AND ${NO_BODY("b")})`;

  /** The query plan of the every-open unverified-excerpt scrub, for checking it stays on indexes. */
  explainExcerptScrub(): string {
    const rows = this.db.prepare(`EXPLAIN QUERY PLAN ${KvStore.UNVERIFIED_SCRUB}`).all() as Array<{ detail: string }>;
    return rows.map((r) => r.detail).join("\n");
  }

  /** Back-compat wrapper: keep the newest `keepPerSession` stored bodies per session, no age filter. */
  pruneBodiesKeepRecent(keepPerSession = 2): { bodiesCleared: number } {
    return { bodiesCleared: this.pruneBodies({ keepPerSession }).bodiesCleared };
  }

  vacuum(): void {
    this.db.exec("VACUUM;");
  }

  getNextTurnIndex(sessionId: string): number {
    const row = this.db
      .prepare("SELECT MAX(turn_index) AS max_turn FROM turns WHERE session_id = ?")
      .get(sessionId) as { max_turn: number | null } | undefined;
    return Number(row?.max_turn ?? 0) + 1;
  }

  close(): void {
    this.db.close();
  }
}

/** Drop every excerpt of request text from a diagnosis, keeping offsets, path, summary and metrics. */
export function redactDiagnosisExcerpts(d: CacheDiagnosis, reason: "privacy" | "pruned"): CacheDiagnosis {
  if (!d.prevSnippet && !d.currSnippet && d.excerptRedacted) return d;
  return {
    ...d,
    prevSnippet: "",
    currSnippet: "",
    prevHighlightOffset: null,
    currHighlightOffset: null,
    excerptRedacted: d.excerptRedacted ?? reason,
  };
}

/** Turns grouped by session, in session and turn order. */
function groupTurns(rows: Array<{ session_id: string; turn_index: number }>): Array<{ sessionId: string; turnIndexes: number[] }> {
  const bySession = new Map<string, number[]>();
  for (const r of rows) {
    const list = bySession.get(r.session_id) ?? [];
    list.push(Number(r.turn_index));
    bySession.set(r.session_id, list);
  }
  return [...bySession]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([sessionId, turnIndexes]) => ({ sessionId, turnIndexes: turnIndexes.sort((x, y) => x - y) }));
}

function nullableNumber(v: number | null | undefined): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function hydrateSessionSummary(r: RawSessionAggRow): SessionSummary {
  const turnCount = Number(r.turn_count ?? 0);
  const pricedTurnCount = Number(r.priced_turn_count ?? 0);
  const unpricedByReason = {
    unpriced: Number(r.unpriced_rate_turn_count ?? 0),
    unmeasured: Number(r.unmeasured_turn_count ?? 0),
    legacy: Number(r.legacy_turn_count ?? 0),
  };
  const knownCostUsd = pricedTurnCount > 0 ? nullableNumber(r.known_cost_usd) : null;
  const knownWastedUsd = nullableNumber(r.known_wasted_usd);
  const wasteUnknown = Number(r.waste_unknown_turn_count ?? 0);
  const hitRateTurnCount = Number(r.hit_rate_turn_count ?? 0);
  const avgHit = hitRateTurnCount > 0 && r.avg_cache_hit_rate !== null ? Number(r.avg_cache_hit_rate) : null;
  const wRead = Number(r.weighted_cache_read_tokens ?? 0);
  const wTotal = Number(r.weighted_total_prompt_tokens ?? 0);
  // A zero-token denominator is no hit rate (never a fallback to the per-turn average).
  const weightedCacheHitRate = hitRateTurnCount === 0 || wTotal <= 0 ? null : Math.min(1, Math.max(0, wRead / wTotal));

  return {
    id: r.id,
    label: r.label,
    command: r.command,
    healed: r.healed === 1,
    createdAtMs: r.created_at_ms,
    turnCount,
    avgCacheHitRate: avgHit,
    weightedCacheHitRate,
    hitRateTurnCount,
    totalCostUsd: turnCount > 0 && pricedTurnCount === turnCount ? knownCostUsd : null,
    knownCostUsd,
    pricedTurnCount,
    localTurnCount: Number(r.local_turn_count ?? 0),
    unpricedTurnCount: unpricedByReason.unpriced + unpricedByReason.unmeasured + unpricedByReason.legacy,
    unpricedByReason,
    priceCoverage: turnCount > 0 ? pricedTurnCount / turnCount : null,
    totalWastedUsd: turnCount > 0 && wasteUnknown === 0 ? (knownWastedUsd ?? 0) : null,
    knownWastedUsd,
    unpricedWasteTurnCount: Number(r.unpriced_waste_turn_count ?? 0),
    wasteUnknownTurnCount: wasteUnknown,
    totalWastedTokens: Number(r.total_wasted_tokens ?? 0),
    totalWastedMs: Number(r.total_wasted_ms ?? 0),
    breakCount: Number(r.break_count ?? 0),
    compactionCount: Number(r.compaction_count ?? 0),
    compactionRecacheUsd:
      Number(r.compaction_recache_unknown_count ?? 0) > 0 ? null : Number(r.compaction_recache_usd ?? 0),
    compactionRecacheTokens: Number(r.compaction_recache_tokens ?? 0),
    compactionRecacheUpperBoundCount: Number(r.compaction_recache_bound_count ?? 0),
    cacheReadCostUsd: pricedTurnCount > 0 ? nullableNumber(r.cache_read_cost_usd) : null,
    cacheWriteCostUsd: pricedTurnCount > 0 ? nullableNumber(r.cache_write_cost_usd) : null,
    uncachedInputCostUsd: pricedTurnCount > 0 ? nullableNumber(r.uncached_input_cost_usd) : null,
  };
}

const COST_STATUSES: ReadonlySet<string> = new Set(["priced", "local", "unpriced", "unmeasured", "legacy"]);

/**
 * Wasted dollars are known when the generation completed, the diagnosis has a figure and the turn is
 * priced, or it recorded a zero loss explicitly (zero tokens and $0). A missing token count stays
 * unknown, and so does every figure of an incomplete generation, a zero included (N16): its counters
 * are preliminary. Must match WASTE_KNOWN, foldTurn() and the open-time re-evaluation (repriceRow).
 */
function wastedUsdKnown(d: CacheDiagnosis, status: CostStatus, complete: boolean): boolean {
  if (!complete || d.wastedUsd === null || d.wastedUsd === undefined) return false;
  return isCostAvailable(status) || (d.wastedTokens === 0 && d.wastedUsd === 0);
}

/**
 * A generation the provider did not complete confirms no compaction (N16): its cache counts are
 * preliminary, so they cannot show the kept part was served. The compaction's structure stays as a
 * note (possible, service unknown) and nothing is counted, as for any compaction whose service
 * cannot be shown (see CompactionFacts.prefixService). On any other kind the note claims no service
 * or re-cache either, and a hit's wording, which says no loss is recorded, is replaced: the loss of
 * an incomplete generation is unknown (Neon T07).
 */
function withoutUnmeasuredCompaction(d: CacheDiagnosis): CacheDiagnosis {
  const c = d.compaction;
  const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
  if (d.kind !== "COMPACTED") {
    if (!c) return d;
    const note = c.prefixService === "served" || c.recacheUsd !== null ? { ...c, prefixService: "unknown" as const, recacheUsd: null } : c;
    const hit = d.kind === "NONE" && d.wastedUsd === 0;
    if (note === c && !hit) return d;
    return {
      ...d,
      compaction: note,
      ...(hit
        ? {
            wastedUsd: null,
            summary:
              `History shaped like a context compaction (${fmt(c.messagesBefore)} → ${fmt(c.messagesAfter)} messages), but the generation ` +
              "did not complete, so its token counts are preliminary: they show neither a cache hit nor a loss, and no loss is counted. " +
              "A loss, if there was one, is unmeasured.",
          }
        : {}),
    };
  }
  const { attribution: _attribution, ...kept } = c ?? ({} as CompactionFacts);
  return {
    ...d,
    kind: "NONE",
    summary:
      `Possible context compaction${c ? ` (${fmt(c.messagesBefore)} → ${fmt(c.messagesAfter)} messages)` : ""}: the request is structured like one, ` +
      "but the generation did not complete, so its token counts are preliminary and cannot show the unchanged part was served from cache. " +
      "The turn is not confirmed as a compaction and no loss is counted: a loss, if there was one, is unmeasured.",
    wastedUsd: null,
    wastedTokens: 0,
    wastedMs: null,
    ...(c
      ? {
          compaction: {
            ...(kept as CompactionFacts),
            prefixService: "unknown" as const,
            recacheUsd: null,
            confidence: "possible" as const,
            evidenceGaps: [],
            expected: false,
          },
        }
      : {}),
  };
}

/**
 * A provisional compaction comparison is kept when its diagnosis shows the request continues that
 * conversation: a confirmed compaction, or one whose only missing evidence is the prefix service
 * (an agent's own continuation structure, tools and system unchanged, a proven chain). Such a
 * request keeps the comparison even when the confirmation is withheld: it stays an unmeasured
 * possible compaction of that turn instead of a zero-loss warm-up (F01, T01). Anything else (no
 * continuation marker, changed context) is not evidence of the same conversation (D01).
 */
export function keepsCompactionComparison(d: CacheDiagnosis): boolean {
  if (d.kind === "COMPACTED") return true;
  const c = d.compaction;
  if (!c || c.confidence !== "possible") return false;
  // An absent list proves nothing (S03): the structural evidence must be recorded as complete.
  const gaps = c.evidenceGaps;
  if (gaps === undefined) return false;
  return gaps.length === 0 && c.prefixService === "unknown";
}

/** A stored turn's diagnosis is one keepsCompactionComparison() accepts (its kind and `$.compaction`). */
function compactionLink(kind: string, compactionJson: string | null): boolean {
  if (kind === "COMPACTED") return true;
  if (!compactionJson) return false;
  try {
    return keepsCompactionComparison({ kind, compaction: JSON.parse(compactionJson) } as CacheDiagnosis);
  } catch {
    return false;
  }
}

/**
 * The key --heal-cache-key injects (`kvdiff-<session id>`) routes the cache of a whole session: it is
 * never a conversation key. Whether it was injected is the turn's own record, never the key's
 * spelling (eighth review, B8-03): a client may send that value itself. With no usable record the
 * key belongs to neither partition (see UNPROVEN_KEY_PREFIX).
 */
function withoutInjectedKey(
  sessionId: string,
  provider: ProviderKind,
  fp: ConversationFingerprint,
  body: string,
  provenance: KeyProvenance,
  turnIndex: number
): ConversationFingerprint {
  if (fp.explicitKey === null || provenance === "client") return fp;
  if (fp.explicitKey === injectedKeyId(sessionId)) {
    return { ...fp, explicitKey: provenance === "injected" ? null : unprovenKeyId(turnIndex) };
  }
  // The key may hash the injected key together with another identity (a Responses `conversation`,
  // Neon U01): read the body's own member, and key the request as it was before the injection.
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return fp;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fp;
  if ((parsed as Record<string, unknown>).prompt_cache_key !== `kvdiff-${sessionId}`) return fp;
  if (provenance === "unknown") return { ...fp, explicitKey: unprovenKeyId(turnIndex) };
  const { prompt_cache_key: _injected, ...asSent } = parsed as Record<string, unknown>;
  return { ...fp, explicitKey: extractConversationFingerprint(provider, Buffer.from(body, "utf8"), asSent).explicitKey };
}

/** The heal note the proxy records when it injected the key (src/heal/canonicalize.ts). */
const INJECTED_KEY_NOTE = "injected stable prompt_cache_key";

/**
 * Whether kvdiff injected the request's cache key, from the turn's heal record: only a healed turn
 * can carry one, and every build that injected one recorded INJECTED_KEY_NOTE among its heal
 * changes. A healed turn whose record is missing, unreadable or empty (no build heals without a
 * change) cannot show either way: "unknown", never taken as injected (Astra B8-03).
 */
type KeyProvenance = "injected" | "client" | "unknown";

function keyProvenance(healed: boolean, healChanges: readonly string[] | null): KeyProvenance {
  if (!healed) return "client";
  if (healChanges === null || healChanges.length === 0) return "unknown";
  return healChanges.some((c) => c.startsWith(INJECTED_KEY_NOTE)) ? "injected" : "client";
}

/** A stored heal record's changes, or null when it is missing or unreadable. */
function parseHealChanges(json: string | null): string[] | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((c): c is string => typeof c === "string") : null;
  } catch {
    return null;
  }
}

/**
 * The key of a row whose kvdiff-spelled key may or may not have been injected (unknown provenance):
 * one of its own, so the row is compared with neither the unkeyed partition nor the client's key
 * (Astra B8-03). Session-scoped like every key; never a hash, so a later pass keeps it as it is.
 */
const UNPROVEN_KEY_PREFIX = "unproven-key:";

function unprovenKeyId(turnIndex: number): string {
  return `${UNPROVEN_KEY_PREFIX}${turnIndex}`;
}

function injectedKeyId(sessionId: string): string {
  return promptCacheKeyId(`kvdiff-${sessionId}`);
}

/**
 * The key of a row without a body, in this build's form (N15): an injected key is dropped, one of
 * unknown provenance gets a partition of its own, and a client key an earlier build stored raw is
 * replaced by its hash. A key spelled like a hash cannot show whether an earlier build hashed it or
 * a client sent that value raw, and without the body nothing can tell, so it is dropped (eighth
 * review, B8-03, R21): never promoted into a namespace, a conversation identity included, it may not
 * belong to. A blank key is no key (Neon S12).
 *
 * The spelling of a stored key never shows that kvdiff minted it (Neon T01, Astra B10-01): a raw
 * client key may start with UNPROVEN_KEY_PREFIX too, and is hashed like any other. The one value kept
 * as it is, so the pass stays a fixed point, is this row's own partition on a row whose heal record
 * (trusted, never client-set) leaves the provenance unknown: that is the value the pass would mint
 * for it, and keeping it isolates the row exactly as minting it does.
 */
function storedKeyId(key: string | null, sessionId: string, provenance: KeyProvenance, turnIndex: number): string | null {
  if (key === null || key.trim().length === 0) return null;
  if (provenance === "unknown" && key === unprovenKeyId(turnIndex)) return key;
  if (provenance !== "client" && (key === `kvdiff-${sessionId}` || key === injectedKeyId(sessionId))) {
    return provenance === "injected" ? null : unprovenKeyId(turnIndex);
  }
  if (/^(?:anthropic-session|prompt-cache-key):[0-9a-f]{32}$/.test(key)) return null;
  return promptCacheKeyId(key);
}

/**
 * The note for a request structured as an agent's own compaction of `candidate` (every structural
 * check passes) when nothing proves the two belong to one conversation (H4): the compaction facts
 * with the candidate named, and no claim about the kept part's service, which was judged against a
 * turn that may be another conversation's. Null when the diagnosis against the candidate shows
 * anything less than that structure.
 */
function possiblePredecessorNote(d: CacheDiagnosis, candidate: TurnRecord): CompactionFacts | null {
  const c = d.compaction;
  if (!c || c.confidence !== "possible" || !c.evidenceGaps || !c.evidenceGaps.includes("baseline_not_proven")) return null;
  if (c.evidenceGaps.some((g) => g !== "baseline_not_proven")) return null;
  const { prefixService: _judgedAgainstCandidate, ...facts } = c;
  return { ...facts, evidenceGaps: ["baseline_not_proven"], recacheUsd: null, expected: false, predecessorTurnIndex: candidate.turnIndex };
}

/**
 * Adds a possible-predecessor note to a built turn. The turn keeps its own comparison; with none
 * (FIRST_TURN) its zero loss was never measured against the conversation it may continue, so the
 * loss becomes unknown instead of a recorded $0. A turn whose own diagnosis already carries
 * compaction facts, or whose usage was not measured, is left as built.
 */
function withPossiblePredecessor(turn: NewTurn, note: CompactionFacts, unproven: UnprovenPredecessor): NewTurn {
  const d = turn.diagnosis;
  if (d.compaction || d.kind === "USAGE_UNAVAILABLE") return turn;
  const notCompared = d.kind === "FIRST_TURN";
  const why =
    unproven === "divergent"
      ? "it shares this conversation's identity, but the recent requests with this system prompt do not form one chain " +
        "(they diverge), so the predecessor could not be established and it is not compared with it"
      : "no conversation identity links it to that turn (they share a system prompt and at most a cache-routing key), " +
        "so it is not compared with it";
  const text =
    ` Possibly a context compaction of turn #${note.predecessorTurnIndex} (${note.messagesBefore} → ${note.messagesAfter} messages): ` +
    `the request is structured like one, but ${why}` +
    (notCompared
      ? " and no loss is counted: a loss on the unchanged tools and system prompt, if there was one, is unmeasured."
      : "; the comparison above stands.");
  return {
    ...turn,
    diagnosis: { ...d, compaction: note, summary: d.summary + text, ...(notCompared ? { wastedUsd: null } : {}) },
  };
}

/**
 * An earlier turn of the session already starts with this request's first message: the opener
 * search found a baseline, or candidates none of which it could choose (also behind a truncated
 * search). A compaction's summary is the request's first item and is new (see detectCompaction),
 * so such a request continues the conversation that summary opened, or nothing shows which turn it
 * continues: it is no compaction of the newest long turn, whatever its history looks like (R10).
 */
function openerSentBefore(sel: { turn: TurnRecord | null; unreliableCandidates?: number | null; openerSeenBefore?: boolean }): boolean {
  return sel.turn !== null || (sel.unreliableCandidates ?? 0) > 0 || sel.openerSeenBefore === true;
}

/**
 * The baseline a request is compared with, given a selection and a pure diagnosis of the request:
 * the provisional compaction comparison when no earlier turn starts with this request's first
 * message (see openerSentBefore) and keepsCompactionComparison() accepts it, else the ordinary
 * selection. Shared by recordTurnAtomic() and findBaselineTurn().
 */
export function resolveBaseline(
  sel: { turn: TurnRecord | null; compactionCandidate: TurnRecord | null; unreliableCandidates?: number | null; openerSeenBefore?: boolean },
  diagnose: (prevTurn: TurnRecord | null) => CacheDiagnosis
): TurnRecord | null {
  return judgeCompactionCandidate(sel, diagnose).turn;
}

/**
 * resolveBaseline() with the reason a provisional compaction comparison was not kept, when there was
 * one (see CompactionCandidateRejection).
 */
function judgeCompactionCandidate(
  sel: { turn: TurnRecord | null; compactionCandidate: TurnRecord | null; unreliableCandidates?: number | null; openerSeenBefore?: boolean },
  diagnose: (prevTurn: TurnRecord | null) => CacheDiagnosis
): { turn: TurnRecord | null; rejection: CompactionCandidateRejection | null } {
  const candidate = sel.compactionCandidate;
  if (!candidate) return { turn: sel.turn, rejection: null };
  if (openerSentBefore(sel)) return { turn: sel.turn, rejection: candidateRejection(candidate, "predecessor", "opener_sent_before") };
  const against = diagnose(candidate);
  if (keepsCompactionComparison(against)) return { turn: candidate, rejection: null };
  return { turn: sel.turn, rejection: rejectionFromDiagnosis(against, candidate, "predecessor") };
}

function candidateRejection(
  candidate: TurnRecord,
  link: CompactionCandidateRejection["link"],
  reason: CompactionRejectionReason,
  evidenceGaps?: CompactionEvidenceGap[]
): CompactionCandidateRejection {
  return { candidateTurnIndex: candidate.turnIndex, link, reason, ...(evidenceGaps ? { evidenceGaps } : {}) };
}

/**
 * Why the diagnosis against a candidate did not make it a compaction comparison (or a note). A
 * diagnosis that could not look at the structure (this turn's usage unmeasured, the candidate's body
 * unavailable: privacy mode, eviction, restart, prune) did not judge it (R05): only a comparison
 * that ran and found no compaction shape is not_compaction. A Responses continuation carries no
 * history to rewrite, so it is not one.
 */
function rejectionFromDiagnosis(
  against: CacheDiagnosis,
  candidate: TurnRecord,
  link: CompactionCandidateRejection["link"]
): CompactionCandidateRejection {
  const c = against.compaction;
  if (!c) {
    const unjudgeable =
      against.kind === "USAGE_UNAVAILABLE" || (against.locationUnavailable !== undefined && against.locationUnavailable !== "server_side_history");
    return candidateRejection(candidate, link, unjudgeable ? "not_judged" : "not_compaction");
  }
  return candidateRejection(candidate, link, "evidence_incomplete", [...(c.evidenceGaps ?? [])]);
}

/**
 * A turn's counters are a measurement: present cache counters, a complete generation and a
 * diagnosis that did not find them unavailable. One rule for live rates, migrated rates and loss
 * figures (D05, S04).
 */
function measurementEligible(usage: TokenUsage | null, complete: boolean, kind: string | undefined): usage is TokenUsage {
  return usage !== null && complete && cacheMeasured(usage) && kind !== "USAGE_UNAVAILABLE";
}

/**
 * Null out a dollar loss the turn cannot back: an unknown price, an unmeasured or legacy cost, or a
 * generation the provider did not complete, which also confirms no compaction (N16). One rule for a
 * turn as it is recorded and as it is read back.
 */
function normalizeDiagnosis(d: CacheDiagnosis, status: CostStatus, complete: boolean): CacheDiagnosis {
  const measured = complete ? d : withoutUnmeasuredCompaction(d);
  if (wastedUsdKnown(measured, status, complete) || measured.wastedUsd === null) return measured;
  // A compaction's one-time re-cache cost is the same figure as its wasted dollars.
  return measured.compaction
    ? { ...measured, wastedUsd: null, compaction: { ...measured.compaction, recacheUsd: null } }
    : { ...measured, wastedUsd: null };
}

/**
 * A row's generation status, by the same rule as GENERATION_STATUS: a row without one (older builds)
 * is complete only when its HTTP status was 2xx, else a provider error (N04).
 */
function generationStatusOf(row: { generation_status?: string | null; status_code: number | string }): GenerationStatus {
  if (row.generation_status && GENERATION_STATUSES.has(row.generation_status)) return row.generation_status as GenerationStatus;
  if (row.generation_status) return "provider_error";
  const code = Number(row.status_code);
  return code >= 200 && code < 300 ? "complete" : "provider_error";
}

/** The row's cost status, by the same rule as COST_STATUS (failed generations are unmeasured). */
function costStatusOf(row: RawTurnSummaryRow): CostStatus {
  const stored = (row.cost_status && COST_STATUSES.has(row.cost_status) ? row.cost_status : "legacy") as CostStatus;
  const complete = generationStatusOf(row) === "complete";
  return !complete && stored !== "local" ? "unmeasured" : stored;
}

function hydrateTurnSummary(row: RawTurnSummaryRow): TurnSummary {
  const costStatus = costStatusOf(row);
  const bodyStatus = bodyStatusOf(row);
  const diagnosis = normalizeDiagnosis(JSON.parse(row.diagnosis_json) as CacheDiagnosis, costStatus, generationStatusOf(row) === "complete");
  return {
    id: Number(row.id),
    sessionId: row.session_id,
    turnIndex: Number(row.turn_index),
    timestampMs: Number(row.timestamp_ms),
    provider: row.provider as ProviderKind,
    endpoint: row.endpoint,
    model: row.model,
    statusCode: Number(row.status_code),
    latencyMs: Number(row.latency_ms),
    healed: row.healed === 1,
    // A record the fingerprint pass reads as missing is no record here either (Neon U10).
    healChanges: parseHealChanges(row.heal_changes_json) ?? [],
    usage: JSON.parse(row.usage_json) as TokenUsage,
    costUsd: isCostAvailable(costStatus) ? Number(row.cost_usd) : null,
    costStatus,
    ...costUncertaintyOf(row, costStatus),
    // Excerpts are cut from the turn's own body: once it is not stored, neither are they.
    diagnosis:
      bodyStatus === "stored" || bodyStatus === "decode_failed" || (!diagnosis.prevSnippet && !diagnosis.currSnippet)
        ? diagnosis
        : redactDiagnosisExcerpts(diagnosis, bodyStatus === "not_stored" ? "privacy" : "pruned"),
    ...(row.request_started_ms !== null && row.request_started_ms !== undefined
      ? { requestStartedMs: Number(row.request_started_ms) }
      : {}),
    responseId: row.response_id ?? null,
    bodyStatus,
    ...(row.cache_ttl_min_ms !== null && row.cache_ttl_min_ms !== undefined &&
    row.cache_ttl_max_ms !== null && row.cache_ttl_max_ms !== undefined
      ? {
          cacheTtl:
            Number(row.cache_ttl_max_ms) === 0
              ? null
              : { minMs: Number(row.cache_ttl_min_ms), maxMs: Number(row.cache_ttl_max_ms) },
        }
      : {}),
    generationStatus: generationStatusOf(row),
  };
}

/**
 * Among the earlier turns that share this request's opener (newest first), the baseline and how it
 * relates to the request (see BaselineRelation). A proven ancestor's stored history is a prefix of
 * this request's; a newer, shorter one (a concurrent subagent's turn with the same opener) never
 * beats a longer one (Neon V02):
 * - a turn that shares more leading messages with this request than the longest proven
 *   ancestor holds, when exactly one such turn, or one chain of them, shares the most: edited (an
 *   inferred edit; a concurrent branch would look the same);
 * - else the longest proven ancestor: ancestor;
 * - null (no reliable comparison) when no candidate is a proven ancestor, or the closest turns are
 *   unrelated branches.
 * A single candidate is the baseline: ancestor when proven, else edited (or unproven without a
 * comparable history). When nothing can be compared (rows without bodies from 0.1.x), the newest is
 * kept, unproven. Only an ancestor is a definitive comparison; the diagnosis marks the others.
 */
interface AncestryCandidate {
  id: number;
  history_hashes: string | null;
  /** Request start (or completion time on older rows). */
  started?: number;
}

/** The length of the longest proven ancestor among the candidates, or null when none is proven. */
function longestAncestor(candidates: AncestryCandidate[], fp: ConversationFingerprint): number | null {
  let best: number | null = null;
  for (const c of candidates) {
    const cmp = compareHistory(c.history_hashes, fp.history);
    if (cmp?.ancestor && (best === null || cmp.length > best)) best = cmp.length;
  }
  return best;
}

function chooseAncestor(candidates: AncestryCandidate[], fp: ConversationFingerprint): { id: number; relation: BaselineRelation } | null {
  const compared = candidates.map((c) => ({ id: Number(c.id), stored: c.history_hashes, cmp: compareHistory(c.history_hashes, fp.history) }));
  if (compared.length === 1) {
    const only = compared[0];
    return { id: only.id, relation: only.cmp?.ancestor ? "ancestor" : only.cmp ? "edited" : "unproven" };
  }
  const known = compared.filter((c) => c.cmp !== null);
  if (known.length === 0) return { id: compared[0].id, relation: "unproven" };
  const ancestors = known.filter((c) => c.cmp!.ancestor);
  if (ancestors.length === 0) return null;
  // Longest proven ancestor; among equal lengths the newest (list order).
  const bestAncestor = ancestors.reduce((best, c) => (c.cmp!.length > best.cmp!.length ? c : best), ancestors[0]);
  const others = known.filter((c) => !c.cmp!.ancestor);
  const bestShared = others.reduce((max, c) => Math.max(max, c.cmp!.shared), 0);
  if (bestShared <= bestAncestor.cmp!.length) return { id: bestAncestor.id, relation: "ancestor" };
  const closest = others.filter((c) => c.cmp!.shared === bestShared).sort((x, y) => y.cmp!.length - x.cmp!.length);
  // Several turns share the most: fine when they are one chain (each a prefix of the longest).
  const longest = closest[0];
  const oneChain = closest.every((c) => c.stored !== null && longest.stored !== null && longest.stored.startsWith(c.stored));
  return oneChain ? { id: longest.id, relation: "edited" } : null;
}

const COST_UNCERTAINTY_REASONS: ReadonlySet<string> = new Set<CostUncertaintyReason>([
  "CACHE_WRITE_SPLIT_INFERRED",
  "CACHE_WRITE_SPLIT_BELOW_TOTAL",
  "CACHE_WRITE_SPLIT_ABOVE_TOTAL",
  "CONTEXT_TIER_INDETERMINATE",
  "CACHE_WRITE_UNREPORTED",
]);

/** The stored uncertainty reasons of a known cost; unknown codes and malformed JSON are dropped. */
function costUncertaintyOf(row: RawTurnSummaryRow, status: CostStatus): { costUncertainReasons?: CostUncertaintyReason[] } {
  if (!row.cost_uncertain || !isCostAvailable(status)) return {};
  try {
    const parsed = JSON.parse(row.cost_uncertain) as unknown;
    if (!Array.isArray(parsed)) return {};
    const reasons = parsed.filter((r): r is CostUncertaintyReason => typeof r === "string" && COST_UNCERTAINTY_REASONS.has(r));
    return reasons.length > 0 ? { costUncertainReasons: reasons } : {};
  } catch {
    return {};
  }
}

/** The usage with effectivePromptTokens set when the billed size exceeds the reported one. */
function withEffectivePrompt(u: TokenUsage): TokenUsage {
  const { effectivePromptTokens: _stale, ...counters } = u;
  const effective = effectivePromptTokens(counters);
  return effective > (u.totalPromptTokens || 0) ? { ...counters, effectivePromptTokens: effective } : counters;
}

/** The stored usage JSON has a non-negative numeric `key`. */
function hasCount(raw: string, key: string): boolean {
  const u = parseObject(raw);
  return u !== null && typeof u[key] === "number" && Number.isFinite(u[key]) && (u[key] as number) >= 0;
}

/** Usage stored by kvdiff 0.1.x, or null when it lacks a counter a price needs. */
function parseLegacyUsage(raw: string): TokenUsage | null {
  let u: unknown;
  try {
    u = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!u || typeof u !== "object" || Array.isArray(u)) return null;
  const rec = u as Record<string, unknown>;
  const count = (k: string): boolean => typeof rec[k] === "number" && Number.isFinite(rec[k]) && (rec[k] as number) >= 0;
  if (!["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens"].every(count)) return null;
  const usage = rec as unknown as TokenUsage;
  if (!count("totalPromptTokens")) {
    usage.totalPromptTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  }
  return usage;
}

function parseObject(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const BODY_STATUSES: ReadonlySet<string> = new Set(["stored", "not_stored", "pruned", "decode_failed", "missing"]);

function bodyStatusOf(row: RawTurnSummaryRow): BodyStatus {
  const hasBody = Number(row.has_body ?? 0) === 1;
  if (row.body_status && BODY_STATUSES.has(row.body_status)) {
    // A row marked stored whose body is empty was cleared by an older kvdiff prune.
    return row.body_status === "stored" && !hasBody ? "pruned" : (row.body_status as BodyStatus);
  }
  return hasBody ? "stored" : "missing";
}

/** The stored request body, or null when a gzip body cannot be decoded. */
function decodeStoredBody(plain: string, gz: Uint8Array | null | undefined): string | null {
  if (gz && gz.byteLength > 0) {
    try {
      return gunzipSync(Buffer.from(gz), { maxOutputLength: MAX_DECOMPRESSED_BODY_BYTES }).toString("utf8");
    } catch {
      return null;
    }
  }
  return plain;
}


function hydrateTurn(row: RawTurnRow): TurnRecord {
  const summary = hydrateTurnSummary(row);
  const decoded = decodeStoredBody(row.raw_request_body, row.raw_request_body_gz);
  if (decoded === null) {
    // Never hand out compressed bytes or a stale plain column as the request body.
    return { ...summary, rawRequestBody: "", bodyStatus: "decode_failed" };
  }
  return { ...summary, rawRequestBody: decoded };
}
