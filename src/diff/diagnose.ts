import type {
  BodyStatus,
  CacheBreakKind,
  CacheDiagnosis,
  CompactionEvidenceGap,
  CompactionFacts,
  LocationUnavailableReason,
  ProviderKind,
  TokenUsage,
  TurnRecord,
} from "../types.js";
import { findByteLcp } from "./lcp.js";
import { byteOffsetToJsonPath, nestsDeeperThan } from "./jsonpath.js";
import { findSectionBreak, type BreakSection } from "./sections.js";
import { detectCompaction, type CompactionShape } from "./compaction.js";
import { costStatusFor, estimateCost, isCostAvailable } from "../pricing.js";
import { cacheMeasured, COUNTER_LABEL, effectivePromptTokens, missingCounters } from "../usage.js";
import { ceilFixed } from "../report/measure-labels.js";
import { compareCodeUnits } from "../strings.js";

type PrefixService = NonNullable<CompactionFacts["prefixService"]>;

const MINUTE_MS = 60_000;
const OPENAI_MIN_CACHE_TOKENS = 1_024;
const LOWEST_ANTHROPIC_MIN_CACHE_TOKENS = 512;
const GEMINI_FLASH_MIN_CACHE_TOKENS = 1_024;
const GEMINI_PRO_MIN_CACHE_TOKENS = 2_048;

/**
 * Tokens a healthy turn may lose against the previous prompt before it is flagged.
 * OpenAI caches in 128-token blocks and Gemini's implicit cache is coarse, so they
 * get a wider floor. On top of the floor, 5% of the previous prompt is tolerated.
 */
const LOSS_FLOOR_TOKENS: Record<ProviderKind, number> = {
  anthropic: 64,
  openai: 160,
  gemini: 256,
  "local-openai": 64,
};
const LOSS_FRACTION = 0.05;

/** Below this share of the previous prompt, a turn counts as a full miss (local: "the whole cache was dropped"). */
const LOCAL_DROPPED_FRACTION = 0.1;
/** Unchanged prompt bytes before a break that should have survived on a dense-attention model (~64 tokens). */
const HYBRID_MIN_STABLE_BYTES = 256;

/**
 * The healthy-hit rule: the turn read from cache and lost no more than the tolerated margin of what
 * it could have read (the smaller of the baseline's prompt and its own). Also used when the store
 * re-evaluates an older row against its baseline (Astra B11-01).
 */
export function healthyHit(provider: ProviderKind, expectedCacheable: number, totalPrompt: number, cacheReadTokens: number): boolean {
  const comparableTokens = Math.min(expectedCacheable, totalPrompt);
  const lostTokens = expectedCacheable > 0 ? Math.max(0, comparableTokens - cacheReadTokens) : 0;
  const allowedLoss = Math.max(LOSS_FLOOR_TOKENS[provider], Math.round(comparableTokens * LOSS_FRACTION));
  return cacheReadTokens > 0 && (expectedCacheable === 0 || lostTokens <= allowedLoss);
}

function safeJsonParse(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    // A body nested too deep to walk is compared byte by byte, like one that is not JSON (N22).
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) && !nestsDeeperThan(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractToolNames(provider: ProviderKind, obj: Record<string, unknown> | null): string[] {
  if (!obj || !Array.isArray(obj.tools)) return [];
  if (provider === "gemini") {
    const names: string[] = [];
    for (const block of obj.tools) {
      if (!block || typeof block !== "object") continue;
      const rec = block as Record<string, unknown>;
      const declLists = [rec.functionDeclarations, rec.function_declarations];
      for (const list of declLists) {
        if (!Array.isArray(list)) continue;
        for (const decl of list) {
          if (decl && typeof decl === "object" && typeof (decl as Record<string, unknown>).name === "string") {
            names.push((decl as Record<string, unknown>).name as string);
          }
        }
      }
    }
    return names;
  }

  const names: string[] = [];
  for (const tool of obj.tools) {
    if (!tool || typeof tool !== "object") continue;
    const rec = tool as Record<string, unknown>;
    if (typeof rec.name === "string") {
      names.push(rec.name);
    } else if (rec.function && typeof rec.function === "object" && typeof (rec.function as Record<string, unknown>).name === "string") {
      names.push((rec.function as Record<string, unknown>).name as string);
    }
  }
  return names;
}

function sameMultisetDifferentOrder(a: string[], b: string[]): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  let different = false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      different = true;
      break;
    }
  }
  if (!different) return false;
  const sortedA = [...a].sort(compareCodeUnits);
  const sortedB = [...b].sort(compareCodeUnits);
  return sortedA.every((v, idx) => v === sortedB[idx]);
}

function isAnthropic1hCacheControl(cc: unknown): boolean {
  if (!cc || typeof cc !== "object" || Array.isArray(cc)) return false;
  const rec = cc as Record<string, unknown>;
  return rec.ttl === "1h" && (rec.type === undefined || rec.type === "ephemeral");
}

/** Whether any breakpoint the request defines asks for the 1h lifetime (same positions as anthropicBreakpoints). */
function hasAnthropic1hCacheControl(body: Record<string, unknown> | null): boolean {
  return body !== null && anthropicBreakpoints(body).some(isAnthropic1hCacheControl);
}

/** Provider cache lifetime in ms, or null when the provider has no time-based expiry (local servers). */
export function cacheTtlMs(provider: ProviderKind, body: Record<string, unknown> | null): number | null {
  if (provider === "local-openai") return null;
  if (provider === "anthropic") {
    // cache_control: {type: "ephemeral", ttl: "1h"} extends the default 5 minutes.
    return hasAnthropic1hCacheControl(body) ? 60 * MINUTE_MS : 5 * MINUTE_MS;
  }
  if (provider === "openai") {
    // In-memory retention is 5 to 10 minutes of inactivity; extended retention keeps prefixes up to 24h.
    return body?.prompt_cache_retention === "24h" ? 24 * 60 * MINUTE_MS : 5 * MINUTE_MS;
  }
  return 5 * MINUTE_MS;
}

/** Lifetime range of the cache prefix a request writes or refreshes. */
export interface CacheTtlPolicy {
  minMs: number;
  maxMs: number;
}

/** Every Anthropic cache_control breakpoint in the request, in render order. */
function anthropicBreakpoints(body: Record<string, unknown>): unknown[] {
  const out: unknown[] = [];
  const visit = (v: unknown): void => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const cc = (v as Record<string, unknown>).cache_control;
      if (cc && typeof cc === "object" && !Array.isArray(cc)) out.push(cc);
    }
  };
  visit(body);
  if (Array.isArray(body.tools)) body.tools.forEach(visit);
  if (Array.isArray(body.system)) body.system.forEach(visit);
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      visit(msg);
      if (msg && typeof msg === "object" && Array.isArray((msg as Record<string, unknown>).content)) {
        for (const part of (msg as Record<string, unknown>).content as unknown[]) {
          visit(part);
          // A tool_result's own content blocks are the fifth position the Messages API defines (Neon T08).
          if (part && typeof part === "object" && (part as Record<string, unknown>).type === "tool_result") {
            const inner = (part as Record<string, unknown>).content;
            if (Array.isArray(inner)) inner.forEach(visit);
          }
        }
      }
    }
  }
  return out;
}

/**
 * The lifetime of the cache prefix a request writes or refreshes, or null when it writes none:
 * local servers have no time-based expiry, and an Anthropic request without a cache_control
 * breakpoint caches nothing. Anthropic breakpoints can mix 1h and 5m lifetimes (1h ones first):
 * the prefix up to the last 1h breakpoint lives an hour, the rest five minutes, so the policy is a
 * range. An unknown body (null) gets the provider's default lifetime.
 */
export function cacheTtlPolicy(provider: ProviderKind, body: Record<string, unknown> | null): CacheTtlPolicy | null {
  if (provider === "local-openai") return null;
  if (provider === "anthropic") {
    if (body === null) return { minMs: 5 * MINUTE_MS, maxMs: 5 * MINUTE_MS };
    const ttls = anthropicBreakpoints(body).map((cc) => (isAnthropic1hCacheControl(cc) ? 60 * MINUTE_MS : 5 * MINUTE_MS));
    if (ttls.length === 0) return null;
    return { minMs: Math.min(...ttls), maxMs: Math.max(...ttls) };
  }
  const ttl = cacheTtlMs(provider, body) ?? 5 * MINUTE_MS;
  return { minMs: ttl, maxMs: ttl };
}

type TtlVerdict = "expired" | "partly_expired" | null;

/**
 * Whether the previous prefix's lifetime ran out between the two requests' starts. "partly_expired":
 * the gap is past the shorter lifetime of a mixed policy but not the longer one.
 */
function ttlVerdict(policy: CacheTtlPolicy | null, gapMs: number, cacheReadTokens: number): TtlVerdict {
  if (!policy) return null;
  if (gapMs > policy.maxMs) return cacheReadTokens === 0 ? "expired" : null;
  if (policy.minMs < policy.maxMs && gapMs > policy.minMs) return "partly_expired";
  return null;
}

function formatTtl(ms: number): string {
  return ms >= 60 * MINUTE_MS ? `${Math.round(ms / (60 * MINUTE_MS))}h` : `${Math.round(ms / MINUTE_MS)}m`;
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

export function formatSeconds(ms: number): string {
  return ms >= 10_000 ? `${(ms / 1000).toFixed(0)} s` : `${(ms / 1000).toFixed(1)} s`;
}

interface LocatedBreak {
  section: BreakSection | null;
  byteOffset: number | null;
  jsonPath: string | null;
  prevSnippet: string;
  currSnippet: string;
  prevHighlightOffset: number | null;
  currHighlightOffset: number | null;
  appendOnly: boolean;
  stablePrefixBytes: number;
}

/** Fallback for bodies that are not JSON objects: first differing raw byte. */
function locateRawBreak(prevBuf: Buffer, currBuf: Buffer): LocatedBreak {
  const lcp = findByteLcp(prevBuf, currBuf);
  const jsonPath = lcp.byteOffset !== null ? byteOffsetToJsonPath(currBuf, lcp.byteOffset) : null;
  const appendOnly = lcp.byteOffset === null || lcp.byteOffset >= prevBuf.length;
  return {
    section: appendOnly ? null : "history",
    byteOffset: lcp.byteOffset,
    jsonPath,
    prevSnippet: lcp.prevSnippet,
    currSnippet: lcp.currSnippet,
    prevHighlightOffset: lcp.prevHighlightOffset,
    currHighlightOffset: lcp.currHighlightOffset,
    appendOnly,
    stablePrefixBytes: lcp.byteOffset ?? prevBuf.length,
  };
}

/**
 * Claude's minimum cacheable prompt length ("Cache limitations",
 * https://platform.claude.com/docs/en/build-with-claude/prompt-caching, read 2026-12-22). A later
 * 5.x model is taken to keep its family's newest value, 512, because a minimum that is too high
 * records a real loss as none; any other model the table does not list gets 1,024, or 2,048 for a
 * Haiku. Amazon Bedrock's table
 * (https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html, read 2026-12-22) has
 * the same minimums except for Opus 4.7, which needs 4,096 there.
 */
export function anthropicMinCacheTokens(model: string): number {
  // Some gateways write the version with a dot (`claude-sonnet-5.6`).
  const id = model.replace(/(\d)\.(\d)/g, "$1-$2");
  if (/(?:fable|mythos|opus|haiku)-5(?!\d)|sonnet-5-(?:[5-9]|[1-9]\d)(?!\d)/i.test(id)) return 512;
  if (/anthropic\.claude-opus-4-7(?!\d)|opus-4-[56](?!\d)|4-[56]-opus|haiku-4-5(?!\d)|4-5-haiku/i.test(id)) return 4_096;
  if (/opus-4-7(?!\d)|mythos-preview|haiku/i.test(id)) return 2_048;
  return 1_024;
}

/**
 * The minimum to hold the previous prompt against, for a turn that read no cache. For a model kvdiff
 * does not know (a gateway alias) anthropicMinCacheTokens is a guess, and a write shorter than it
 * proves it too high; 512, the lowest minimum either table lists, is then used. Without a read, the
 * total write count is the longest cached prefix. Its 1h part alone may be under the minimum.
 */
function minCacheTokensGivenWrite(model: string, usage: TokenUsage): number {
  const minimum = anthropicMinCacheTokens(model);
  const written = usage.cacheWriteTokens;
  return written > 0 && written < minimum ? LOWEST_ANTHROPIC_MIN_CACHE_TOKENS : minimum;
}

const UNAVAILABLE_TEXT: Record<LocationUnavailableReason, string> = {
  not_stored: "was not stored (privacy mode, --no-store-body)",
  evicted: "was dropped from kvdiff's in-memory cache of recent bodies (privacy mode, --no-store-body)",
  restarted: "was recorded by an earlier kvdiff run and privacy mode keeps bodies only in memory",
  pruned: "was cleared by kvdiff prune",
  decode_failed: "could not be decoded from the database",
  missing: "is not in the database",
  server_side_history: "carries only new input items: OpenAI keeps the history server-side (previous_response_id)",
};

/** An OpenAI Responses continuation: the history lives on the provider (previous_response_id). */
function continuesServerSide(provider: ProviderKind, body: Record<string, unknown> | null): boolean {
  return (
    (provider === "openai" || provider === "local-openai") &&
    body !== null &&
    typeof body.previous_response_id === "string" &&
    body.previous_response_id.length > 0
  );
}

const SERVER_SIDE_TEXT =
  "server-side history, not comparable: this request continues previous_response_id, so the provider holds the " +
  "conversation and the request carries only new input items. No byte location can be given";

function reasonFromBodyStatus(status: BodyStatus | undefined): LocationUnavailableReason {
  if (status === "not_stored" || status === "pruned" || status === "decode_failed") return status;
  return "missing";
}

/**
 * Why the baseline body cannot be compared, or null when it can. An explicit reason from the
 * caller (the proxy knows about its in-memory cache) wins; otherwise an empty body is explained
 * by the turn's stored body status.
 */
function baselineBodyUnavailable(
  prevTurn: TurnRecord,
  explicit: LocationUnavailableReason | null | undefined
): LocationUnavailableReason | null {
  if (explicit) return explicit;
  if (prevTurn.rawRequestBody.length > 0) return null;
  return reasonFromBodyStatus(prevTurn.bodyStatus);
}

/** Why a turn could not be measured, naming the counters the provider left out. */
function usageUnavailableSummary(usage: TokenUsage): string {
  const missing = missingCounters(usage);
  const advice =
    "For OpenAI streaming, enable stream_options: { include_usage: true }; for vLLM, start the server with --enable-prompt-tokens-details.";
  if (missing.length === 4 || !usage.reported) {
    return `Provider response included no token usage metrics. ${advice}`;
  }
  const names = missing.map((k) => COUNTER_LABEL[k]).join(", ");
  return `Provider response did not report ${names} token counts, so this turn's cache behaviour cannot be measured. ${advice}`;
}

/**
 * What the provider's token counts show about a compaction's kept part (tools, system prompt, kept
 * messages). Providers report how many prompt tokens were read from cache, not where the read ended,
 * so only full service can be shown, and only strictly (Neon S04):
 * - served: the kept part's token bound from its bytes is known and above 0 (see
 *   CompactionShape.keptTokenBound, null where its bytes bound nothing, R06), the baseline reported
 *   prompt tokens, and the cache reads reach the smaller of the two, with no tolerance (a tolerance
 *   proves nothing was missed only up to itself, R04). The baseline's prompt held the kept part, and a
 *   cache read is a prefix, so one that long covers it.
 * - unknown: everything else, an empty kept part and zero reads included. Never a confirmation, and
 *   never a loss: kvdiff counts no miss on a compaction, so the loss of one it cannot confirm is not
 *   measured. A breakpoint on the kept part, the time since the baseline or a plausible
 *   bytes-per-token ratio prove nothing (T01, R04). Real text runs about four bytes a token, so a
 *   kept part that was served in full is usually unknown, not served (N08).
 *
 * The kept bound and the new items' bytes (CompactionShape.newItemBytes) are both upper bounds, so
 * together they bound the whole prompt. A measured prompt above their sum means one sizing
 * assumption failed, and reads that reach the kept bound then prove nothing: unknown, checked before
 * any service conclusion (Astra R04). New items whose bytes bound nothing (opaqueNewContent) cannot
 * contradict.
 */
function keptPrefixService(
  shape: CompactionShape,
  baselinePromptTokens: number,
  cacheReadTokens: number,
  totalPromptTokens: number
): PrefixService {
  const bound = shape.keptTokenBound;
  if (bound === null || bound <= 0 || baselinePromptTokens <= 0) return "unknown";
  const kept = Math.min(bound, baselinePromptTokens);
  if (!shape.opaqueNewContent && kept + shape.newItemBytes < totalPromptTokens) return "unknown";
  return cacheReadTokens >= kept ? "served" : "unknown";
}

/**
 * What this build's rule makes of a compaction an earlier build recorded as confirmed, from the two
 * stored requests and the counts (Astra R04, historical part; B11-01):
 * - "confirmed": structured like a compaction of the earlier request with no structural gap, and
 *   the kept part's service is shown (see keptPrefixService);
 * - "unproven": the structure holds but the service is not shown, or a body is missing or
 *   unreadable, so nothing shows what the structure is: a confirmation nothing backs is withdrawn;
 * - "not_compaction": both requests are read and are not structured as a compaction: `gaps` lists the
 *   structural checks that failed, empty when there is no compaction shape at all, and `served` says
 *   whether a shape's kept part was still shown served (a note's service claim, R04).
 * The continuity link is not rechecked: the earlier build's store chose the baseline.
 */
export type CompactionRecheck =
  | { outcome: "confirmed" }
  | { outcome: "unproven" }
  | { outcome: "not_compaction"; gaps: CompactionEvidenceGap[]; served: boolean };

export function recheckConfirmedCompaction(
  provider: ProviderKind,
  prevBody: string | null,
  currBody: string | null,
  baselineUsage: TokenUsage,
  currUsage: TokenUsage
): CompactionRecheck {
  if (!prevBody || !currBody) return { outcome: "unproven" };
  const prevObj = safeJsonParse(prevBody);
  const currObj = safeJsonParse(currBody);
  if (!prevObj || !currObj) return { outcome: "unproven" };
  const shape = detectCompaction(provider, prevObj, currObj);
  if (!shape) return { outcome: "not_compaction", gaps: [], served: false };
  const served =
    keptPrefixService(shape, effectivePromptTokens(baselineUsage), currUsage.cacheReadTokens, effectivePromptTokens(currUsage)) === "served";
  if (shape.gaps.length > 0) return { outcome: "not_compaction", gaps: [...shape.gaps], served };
  return served ? { outcome: "confirmed" } : { outcome: "unproven" };
}

/** Provider-specific advice for keeping the prefix in front of the history cached across compaction. */
function compactionAdvice(provider: ProviderKind): string {
  if (provider === "anthropic") {
    return (
      "Keep the system prompt and tools byte-stable so they stay cached across compaction, and put a cache_control " +
      "breakpoint at the end of the system prompt (tools render before it, so one breakpoint covers both)."
    );
  }
  if (provider === "openai") {
    return (
      "Keep the instructions and tools byte-stable so they stay cached across compaction, and set prompt_cache_key " +
      "so the compacted conversation is routed to the same cache."
    );
  }
  if (provider === "gemini") {
    return "Keep systemInstruction and tools byte-stable so they stay cached across compaction.";
  }
  return "Keep the system prompt and tools byte-stable so they stay cached across compaction.";
}

/** "16 earlier messages were replaced by a summary[ after 2 kept messages]". */
function replacedText(facts: CompactionFacts): string {
  const n = facts.replacedMessages;
  return (
    `${fmtInt(n)} earlier ${n === 1 ? "message was" : "messages were"} replaced by a summary` +
    (facts.keptMessages > 0 ? ` after ${fmtInt(facts.keptMessages)} kept ${facts.keptMessages === 1 ? "message" : "messages"}` : "")
  );
}

/**
 * "The other 4,800 prompt tokens, the summary and what follows it, were processed without a cache
 * read (4,640 written to the cache, 160 as ordinary input)": what was measured, nothing more (T04).
 */
function uncachedText(facts: CompactionFacts, followingItems: number): string {
  const uncached = facts.uncachedTokens ?? facts.rewrittenTokens;
  const what = followingItems > 0 ? "the summary and what follows it" : "the summary";
  const writes = facts.cacheWriteTokens;
  const split =
    typeof writes === "number"
      ? ` (${fmtInt(writes)} written to the cache, ${fmtInt(Math.max(0, uncached - writes))} as ordinary input)`
      : "";
  return `The other ${fmtInt(uncached)} prompt tokens, ${what}, were processed without a cache read${split}`;
}

/**
 * "The provider processed 6,000 prompt tokens without a cache read (...): its counts cannot show how
 * many belonged to the summary and what follows it, and how many to the unchanged part." For a kept
 * part whose service is not known, no share is assigned to either (B8-04).
 */
function uncachedNeutralText(facts: CompactionFacts, followingItems: number): string {
  const uncached = facts.uncachedTokens ?? facts.rewrittenTokens;
  const what = followingItems > 0 ? "the summary and what follows it" : "the summary";
  const writes = facts.cacheWriteTokens;
  const split =
    typeof writes === "number"
      ? ` (${fmtInt(writes)} written to the cache, ${fmtInt(Math.max(0, uncached - writes))} as ordinary input)`
      : "";
  return (
    `The provider processed ${fmtInt(uncached)} prompt tokens without a cache read${split}: its counts cannot show how many ` +
    `belonged to ${what} and how many to the unchanged part`
  );
}

/** The COMPACTED summary: what was replaced, what still hit, what was processed again and what it cost. */
function compactionSummary(provider: ProviderKind, facts: CompactionFacts, followingItems: number, wastedMs: number | null): string {
  const kept = `Tools and system prompt were unchanged and fully served from cache (${fmtInt(facts.keptPrefixTokens)} prompt tokens).`;
  const bound = facts.attribution === "upper_bound";
  const time = wastedMs !== null ? `, ${formatSeconds(wastedMs)}` : "";
  const cost =
    facts.recacheUsd === null
      ? `a one-time cost (price unknown${time})`
      : `a one-time cost of ${bound ? `at most $${ceilFixed(facts.recacheUsd, 4)}` : `$${facts.recacheUsd.toFixed(4)}`} over cache reads${time}, a counterfactual estimate`;
  // The provider reports one count for everything after the kept part, so the request that follows
  // the summary cannot be taken out of it (R04).
  const share = bound ? " The request that follows the summary is part of that count, so the compaction's own share is smaller." : "";
  return (
    `Context compacted (${fmtInt(facts.messagesBefore)} → ${fmtInt(facts.messagesAfter)} messages): ${replacedText(facts)}. ${kept} ` +
    `${uncachedText(facts, followingItems)}: ${cost}.${share} ` +
    `One miss per compaction is expected; only repeated misses on the turns after it are a problem. ${compactionAdvice(provider)}`
  );
}

const SERVICE_UNKNOWN_TEXT =
  "the provider's token counts cannot show whether the cache reads cover all of the unchanged part in front of the summary";

/** Why an agent's own compaction is not confirmed: its unproven link, its unproven cache service, or both. */
function notConfirmedReasons(
  shape: CompactionShape,
  baselinePromptTokens: number,
  totalPromptTokens: number,
  gaps: readonly CompactionEvidenceGap[],
  service: PrefixService
): string[] {
  const why = gaps.map((g) => GAP_TEXT[g]);
  if (service === "served") return why;
  if (shape.keptTokenBound === 0) why.push("nothing is kept in front of the summary, so no cache read can prove it");
  else if (shape.keptTokenBound === null) {
    why.push(
      "the unchanged part holds content its bytes do not bound (a server tool, an MCP server, a stored prompt, a context cache, " +
        "an output schema, media or a URL), so no cache read can prove it was served"
    );
  } else if (baselinePromptTokens <= 0) why.push("the earlier turn reported no prompt tokens, so it bounds nothing");
  else if (!shape.opaqueNewContent && Math.min(shape.keptTokenBound, baselinePromptTokens) + shape.newItemBytes < totalPromptTokens) {
    why.push(
      `the prompt (${fmtInt(totalPromptTokens)} tokens) is larger than the unchanged part and the new messages can hold by their size ` +
        `(at most ${fmtInt(Math.min(shape.keptTokenBound, baselinePromptTokens) + shape.newItemBytes)}), so the request's sizes do not explain the counts`
    );
  } else why.push(SERVICE_UNKNOWN_TEXT);
  return why;
}

/**
 * An agent's own compaction that is not confirmed (see keptPrefixService and baseline_not_proven): a
 * possible compaction. kvdiff counts no miss on a compaction, so nothing is counted and its loss is
 * not measured, for the unchanged part, the summary and what follows it alike.
 */
function unmeasuredCompactionSummary(facts: CompactionFacts, followingItems: number, why: readonly string[]): string {
  return (
    `Possible context compaction (${fmtInt(facts.messagesBefore)} → ${fmtInt(facts.messagesAfter)} messages): ${replacedText(facts)}, ` +
    `with everything in front of it unchanged. ${fmtInt(facts.keptPrefixTokens)} prompt tokens were read from cache. It is not confirmed ` +
    `(${why.join("; ")}). kvdiff counts no miss on a compaction, so no loss is counted and the turn's loss is not measured: it counts as unmeasured, not as $0. ` +
    `${uncachedNeutralText(facts, followingItems)}.`
  );
}

const GAP_TEXT: Record<CompactionEvidenceGap, string> = {
  no_summary_marker: "the first message is not an agent's own compaction summary",
  small_history: "the previous request had too few messages",
  few_replaced: "less than half of the earlier history was replaced",
  too_many_new_items: "too many new messages follow the replacement",
  // Everything rendered in front of the history, not only tools and system prompt (Astra B10-05).
  context_changed: "what renders in front of the history changed too (tools, system prompt, an output schema or other context)",
  baseline_not_proven: "the baseline is not the proven predecessor of this request",
};

const INFERRED_TEXT =
  " Uncertain comparison: the baseline is not a proven ancestor of this request (it was matched by a shared opening or " +
  "system prompt), so a separate branch of the conversation would look the same.";

/**
 * Note on a turn whose history is shaped like a compaction but whose evidence is incomplete. Written
 * after the accounting is decided (D07): a miss is counted as an ordinary one, a hit records no loss.
 */
function possibleCompactionNote(facts: CompactionFacts, counted: boolean): string {
  const gaps = [
    ...(facts.evidenceGaps ?? []).map((g) => GAP_TEXT[g]),
    ...(facts.prefixService === "unknown" ? [SERVICE_UNKNOWN_TEXT] : []),
  ].join("; ");
  return (
    ` Possibly a context compaction (${fmtInt(facts.messagesBefore)} → ${fmtInt(facts.messagesAfter)} messages), ` +
    `but the evidence is incomplete (${gaps}), so ` +
    (counted ? "it is counted as an ordinary miss." : "it is not treated as one; the cache still served the prompt, so no loss is recorded.")
  );
}

export function diagnoseCacheBreak(params: {
  provider: ProviderKind;
  prevTurn: TurnRecord | null;
  currBody: Buffer;
  currObj?: Record<string, unknown> | null;
  currModel: string;
  currTimestampMs: number;
  currUsage: TokenUsage;
  /**
   * When the current request reached kvdiff. Cache age is measured between the two requests'
   * starts (the prefix is written and read during prefill), not their completions. Defaults to
   * currTimestampMs.
   */
  currRequestStartMs?: number;
  /**
   * The baseline's request body is not available (and why). When set, or when the baseline body is
   * empty, no byte comparison is run: the diagnosis uses token counts and timing only.
   */
  prevBodyUnavailable?: LocationUnavailableReason | null;
}): CacheDiagnosis {
  const { provider, prevTurn, currBody, currModel, currTimestampMs, currUsage } = params;

  const currObj =
    params.currObj === undefined ? safeJsonParse(currBody.toString("utf8")) : nestsDeeperThan(params.currObj) ? null : params.currObj;
  const ttl = cacheTtlMs(provider, currObj);
  // Effective (billed) prompt sizes, as the estimator and the hit rates use (N05).
  const expectedCacheable = prevTurn ? effectivePromptTokens(prevTurn.usage) : 0;
  // Prices in force when the request started (a scheduled price change mid-request does not apply).
  const atMs = params.currRequestStartMs ?? currTimestampMs;
  const costEst = estimateCost(currModel, currUsage, expectedCacheable, {
    provider,
    ttl1h: provider === "anthropic" && ttl === 60 * MINUTE_MS,
    atMs,
  });
  const { cacheHitRate, pricingKnown } = costEst;
  // A loss in tokens is a fact; its dollar figure exists only when the turn can be priced.
  const wastedUsd = isCostAvailable(costStatusFor(currModel, provider, currUsage)) ? costEst.wastedUsd : null;

  if (!cacheMeasured(currUsage)) {
    return {
      kind: "USAGE_UNAVAILABLE",
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      prevHighlightOffset: null,
      currHighlightOffset: null,
      prevTurnIndex: prevTurn ? prevTurn.turnIndex : null,
      summary: usageUnavailableSummary(currUsage),
      wastedUsd: null,
      cacheHitRate: null,
      wastedTokens: 0,
      wastedMs: null,
      pricingKnown,
    };
  }

  if (!prevTurn) {
    return {
      kind: "FIRST_TURN",
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      prevHighlightOffset: null,
      currHighlightOffset: null,
      prevTurnIndex: null,
      summary: "Initial turn: warming the prompt cache prefix.",
      wastedUsd: 0,
      cacheHitRate,
      wastedTokens: 0,
      wastedMs: null,
      pricingKnown,
    };
  }

  const unavailable = baselineBodyUnavailable(prevTurn, params.prevBodyUnavailable);
  const prevBuf = unavailable ? Buffer.alloc(0) : Buffer.from(prevTurn.rawRequestBody, "utf8");
  const prevObj = unavailable ? null : safeJsonParse(prevTurn.rawRequestBody);
  // Comparing against an empty or missing body would invent a location, so none is reported.
  const located: LocatedBreak = unavailable
    ? {
        section: null,
        byteOffset: null,
        jsonPath: null,
        prevSnippet: "",
        currSnippet: "",
        prevHighlightOffset: null,
        currHighlightOffset: null,
        appendOnly: false,
        stablePrefixBytes: 0,
      }
    : (findSectionBreak(provider, prevBuf, currBody, prevObj ?? undefined, currObj ?? undefined) ??
      locateRawBreak(prevBuf, currBody));
  // Responses continuations send tools and instructions in full, but not the history: a difference
  // anywhere else would be an invented location.
  const serverSide =
    !unavailable &&
    (continuesServerSide(provider, currObj ?? null) || continuesServerSide(provider, prevObj)) &&
    located.section !== "tools" &&
    located.section !== "system";
  if (serverSide) {
    Object.assign(located, {
      section: null,
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      prevHighlightOffset: null,
      currHighlightOffset: null,
      appendOnly: false,
      stablePrefixBytes: 0,
    });
  }
  const locationReason: LocationUnavailableReason | null = unavailable ?? (serverSide ? "server_side_history" : null);

  const isLocal = provider === "local-openai";

  const totalPrompt = effectivePromptTokens(currUsage);
  // What this request could have read from cache: no more than the previous prompt, and no more
  // than its own. The loss, its tolerated margin and "partial" are all measured against it (N07):
  // scaled by the previous prompt alone, a prompt that shrank would be allowed to lose all of itself.
  const comparableTokens = Math.min(expectedCacheable, totalPrompt);
  const lostTokens = expectedCacheable > 0 ? Math.max(0, comparableTokens - currUsage.cacheReadTokens) : 0;
  const isHealthyHit = healthyHit(provider, expectedCacheable, totalPrompt, currUsage.cacheReadTokens);

  const base = {
    byteOffset: located.byteOffset,
    jsonPath: located.jsonPath,
    prevSnippet: located.prevSnippet,
    currSnippet: located.currSnippet,
    prevHighlightOffset: located.prevHighlightOffset,
    currHighlightOffset: located.currHighlightOffset,
    prevTurnIndex: prevTurn.turnIndex,
    cacheHitRate,
    pricingKnown,
    ...(locationReason ? { locationUnavailable: locationReason } : {}),
  };

  // Compaction rewrites the history on purpose. A confirmed one is reported even when the shrunken
  // prompt lost less than the healthy-hit margin of the old one, because the history did change.
  const compactionShape: CompactionShape | null =
    !unavailable && !serverSide && located.section === "history" && currModel === prevTurn.model
      ? detectCompaction(provider, prevObj, currObj)
      : null;
  let possibleCompaction: CompactionFacts | null = null;
  if (compactionShape) {
    const gaps: CompactionEvidenceGap[] = [...compactionShape.gaps];
    // Continuity: only the store's selection can prove the baseline is this request's predecessor.
    if (prevTurn.baselineRelation !== "predecessor") gaps.push("baseline_not_proven");
    // The prefix in front of the rewrite (tools, system prompt) was cached before. Confirmation needs
    // proof, in tokens, that it was served in full now; without it the service is unknown, neither a
    // confirmation nor a loss (see keptPrefixService).
    const uncachedTokens = Math.max(0, totalPrompt - currUsage.cacheReadTokens);
    const service = keptPrefixService(compactionShape, expectedCacheable, currUsage.cacheReadTokens, totalPrompt);
    // A separate write count exists only where the provider reports one (Anthropic).
    const writesReported =
      currUsage.cacheWriteImplied !== true &&
      currUsage.reported?.cacheWrite !== false &&
      (provider === "anthropic" || currUsage.cacheWriteTokens > 0);
    const shapeFacts = {
      messagesBefore: compactionShape.messagesBefore,
      messagesAfter: compactionShape.messagesAfter,
      keptMessages: compactionShape.keptMessages,
      replacedMessages: compactionShape.replacedMessages,
      keptPrefixTokens: currUsage.cacheReadTokens,
      uncachedTokens,
      ...(writesReported ? { cacheWriteTokens: Math.min(uncachedTokens, currUsage.cacheWriteTokens) } : {}),
      prefixService: service,
      rewrittenTokens: uncachedTokens,
    };
    if (gaps.length > 0 || service !== "served") {
      possibleCompaction = { ...shapeFacts, recacheUsd: null, confidence: "possible", evidenceGaps: gaps, expected: false };
      // An agent's own compaction (every structural check passed) whose link to the turn it compacted
      // or whose kept part's service is unproven: a possible compaction. kvdiff counts no miss on a
      // compaction, so nothing is counted for the kept part, the summary or the request behind it,
      // and the loss is not measured (owner decision, 2026-12-20), within the ordinary hit margin
      // too: a possible compaction's loss is never a measured $0 (Astra B10-03).
      if (gaps.every((g) => g === "baseline_not_proven")) {
        const why = notConfirmedReasons(compactionShape, expectedCacheable, totalPrompt, gaps, service);
        return {
          ...base,
          kind: "NONE",
          summary: unmeasuredCompactionSummary(possibleCompaction, compactionShape.followingItems, why) + INFERRED_TEXT,
          wastedUsd: null,
          wastedTokens: 0,
          wastedMs: null,
          compaction: possibleCompaction,
          baselineInferred: true,
        };
      }
    } else {
      // Counterfactual premium: what processing the uncached tokens cost over reading them from cache.
      const premium = estimateCost(currModel, currUsage, totalPrompt, {
        provider,
        ttl1h: provider === "anthropic" && ttl === 60 * MINUTE_MS,
        atMs,
      }).wastedUsd;
      const recacheUsd = isCostAvailable(costStatusFor(currModel, provider, currUsage)) ? premium : null;
      let compactionMs: number | null = null;
      if (
        uncachedTokens > 0 &&
        typeof currUsage.promptMs === "number" &&
        currUsage.promptMs > 0 &&
        typeof currUsage.promptEvalTokens === "number" &&
        currUsage.promptEvalTokens > 0
      ) {
        compactionMs = Math.round(currUsage.promptMs * Math.min(1, uncachedTokens / currUsage.promptEvalTokens));
      }
      // Items after the summary (the next request, restored files) are in the same uncached count:
      // the figures then bound the compaction's own share from above (R04).
      const facts: CompactionFacts = {
        ...shapeFacts,
        ...(compactionShape.followingItems > 0 ? { attribution: "upper_bound" as const } : {}),
        recacheUsd,
        confidence: "confirmed",
        expected: true,
      };
      return {
        ...base,
        kind: "COMPACTED",
        summary: compactionSummary(provider, facts, compactionShape.followingItems, compactionMs),
        wastedUsd: recacheUsd,
        wastedTokens: uncachedTokens,
        wastedMs: compactionMs,
        compaction: facts,
      };
    }
  }
  // A baseline matched by opener or system prompt, not proven an ancestor: the byte-level cause is
  // inferred (H4). The miss is still counted; only a caller-chosen baseline (no relation) is trusted.
  const relation = prevTurn.baselineRelation;
  const inferred = relation === "edited" || relation === "unproven" || relation === "predecessor";
  const notes = (possibleCompaction ? possibleCompactionNote(possibleCompaction, true) : "") + (inferred ? INFERRED_TEXT : "");
  const extras = {
    ...(possibleCompaction ? { compaction: possibleCompaction } : {}),
    ...(inferred ? { baselineInferred: true as const } : {}),
  };

  if (isHealthyHit) {
    const reuse = isLocal
      ? ` Reused ${fmtInt(currUsage.cacheReadTokens)} of ${fmtInt(totalPrompt)} prompt tokens.`
      : "";
    return {
      ...base,
      kind: "NONE",
      summary:
        `Cache hit (${Math.round(cacheHitRate * 100)}%): prefix stayed stable.${reuse}` +
        (possibleCompaction ? possibleCompactionNote(possibleCompaction, false) : "") +
        (inferred ? INFERRED_TEXT : ""),
      wastedUsd: 0,
      wastedTokens: 0,
      wastedMs: null,
      // The comparison is as inferred on a hit as on a miss (H4).
      ...extras,
    };
  }

  // Re-read cost: tokens, and time when the server reports prompt timings (llama.cpp).
  const wastedTokens = lostTokens;
  let wastedMs: number | null = null;
  if (
    wastedTokens > 0 &&
    typeof currUsage.promptMs === "number" &&
    currUsage.promptMs > 0 &&
    typeof currUsage.promptEvalTokens === "number" &&
    currUsage.promptEvalTokens > 0
  ) {
    wastedMs = Math.round(currUsage.promptMs * Math.min(1, wastedTokens / currUsage.promptEvalTokens));
  }

  // "Partial" only when a meaningful share survived; 22 of 2,737 tokens is a miss.
  const partial = comparableTokens > 0 && currUsage.cacheReadTokens >= comparableTokens * LOCAL_DROPPED_FRACTION;
  const reread =
    wastedTokens > 0
      ? ` Re-read ${fmtInt(wastedTokens)} of ${fmtInt(comparableTokens)} previously cached tokens${wastedMs !== null ? ` (${formatSeconds(wastedMs)})` : ""}.`
      : "";
  const lead = (text: string): string => (partial ? `Partial hit: ${text}` : text);
  const where = `${located.jsonPath ?? "$"} (byte ${located.byteOffset ?? 0})`;

  let kind: CacheBreakKind = "UNKNOWN";
  let summary = serverSide
    ? lead(`Cache miss; ${SERVER_SIDE_TEXT}. Token counts are measured.`)
    : unavailable
    ? lead(
        `Cache miss; location unavailable (${unavailable}): baseline turn #${prevTurn.turnIndex}'s request body ` +
          `${UNAVAILABLE_TEXT[unavailable]}, so the prompts could not be compared byte by byte. Token counts are measured.`
      )
    : lead(`Cache miss at ${where}.`);
  let fullReprocess = false;

  // The prefix that could have expired is the one the previous request wrote, so its policy applies
  // (from its body, else the policy stored with it). Age runs from request start to request start.
  const prevPolicy = prevObj
    ? cacheTtlPolicy(provider, prevObj)
    : prevTurn.cacheTtl !== undefined
      ? prevTurn.cacheTtl
      : cacheTtlPolicy(provider, null);
  const policyKnown = prevObj !== null || prevTurn.cacheTtl !== undefined;
  // Rows from older versions have only a completion time: their start is estimated from latency.
  const startEstimated = prevTurn.requestStartedMs === undefined || prevTurn.requestStartedMs === null;
  const prevStartMs = startEstimated
    ? prevTurn.timestampMs - Math.max(0, prevTurn.latencyMs || 0)
    : (prevTurn.requestStartedMs as number);
  // Without this request's start the gap runs to its completion time, which overstates it (M12).
  const currStartMissing = params.currRequestStartMs === undefined || params.currRequestStartMs === null;
  const gapMs = (params.currRequestStartMs ?? currTimestampMs) - prevStartMs;
  // Nothing can expire that was never cached: an Anthropic baseline that reported neither cache
  // reads nor writes had no cached prefix. Implicit caches (OpenAI without a write count, Gemini)
  // do not report writes, so a baseline without reads may or may not have left one behind; an
  // explicit positive write count confirms it did.
  const prevUsage = prevTurn.usage;
  const prevCountersReported = prevUsage.usageAvailable !== false && prevUsage.reported?.cacheWrite === true && prevUsage.reported?.cacheRead === true;
  const prevCachedNothing =
    provider === "anthropic" && prevCountersReported && prevUsage.cacheReadTokens === 0 && prevUsage.cacheWriteTokens === 0;
  const prevWritesExplicit = prevUsage.cacheWriteImplied !== true && prevUsage.cacheWriteTokens > 0;
  const prevWritesUnreported = (provider === "openai" || provider === "gemini") && prevUsage.cacheReadTokens === 0 && !prevWritesExplicit;
  // A write count the provider did report as zero (not an absent count), so the text says so (M12).
  const prevWritesZeroReported =
    prevWritesUnreported && prevUsage.cacheWriteImplied !== true && prevUsage.reported?.cacheWrite === true && prevUsage.cacheWriteTokens === 0;
  // An Anthropic baseline with zero reads and writes whose counter provenance was not recorded
  // (older rows), or whose provenance says a cache counter was missing: whether it cached anything
  // is unknown.
  const prevProvenanceMissing =
    provider === "anthropic" &&
    (!prevUsage.reported || prevUsage.reported.cacheRead !== true || prevUsage.reported.cacheWrite !== true) &&
    prevUsage.cacheReadTokens === 0 &&
    prevUsage.cacheWriteTokens === 0;
  const prevCacheUnconfirmed = prevWritesUnreported || prevProvenanceMissing;
  const verdict = prevCachedNothing ? null : ttlVerdict(prevPolicy, gapMs, currUsage.cacheReadTokens);
  const gapText =
    `${Math.round(gapMs / 1000)}s elapsed between the two requests' starts` +
    (startEstimated ? " (the previous start is estimated from its completion time and latency)" : "") +
    (currStartMissing ? " (this request's start is not recorded, so its completion time is used)" : "");
  let ttlUncertain = false;

  if (currModel !== prevTurn.model) {
    kind = "MODEL_CHANGED";
    summary = `Model switched from ${prevTurn.model} to ${currModel}, invalidating KV prefix.`;
  } else if (
    (provider === "openai" && totalPrompt > 0 && totalPrompt < OPENAI_MIN_CACHE_TOKENS) ||
    (provider === "gemini" &&
      totalPrompt > 0 &&
      totalPrompt < (/flash/i.test(currModel) ? GEMINI_FLASH_MIN_CACHE_TOKENS : GEMINI_PRO_MIN_CACHE_TOKENS)) ||
    (provider === "anthropic" &&
      located.appendOnly &&
      totalPrompt > 0 &&
      currUsage.cacheReadTokens === 0 &&
      currUsage.cacheWriteTokens === 0 &&
      totalPrompt < anthropicMinCacheTokens(currModel))
  ) {
    kind = "PREFIX_TOO_SHORT";
    summary = `Prompt (${totalPrompt} tokens) is below ${provider} minimum cacheable prefix threshold.`;
  } else if (
    prevCachedNothing &&
    cacheMeasured(prevUsage) &&
    located.appendOnly &&
    expectedCacheable > 0 &&
    // A read that is not a healthy hit is shorter than the previous prompt, so that prompt was long enough.
    currUsage.cacheReadTokens === 0 &&
    expectedCacheable < minCacheTokensGivenWrite(currModel, currUsage)
  ) {
    // The conversation grew past the minimum: the previous prompt was too short to leave a cached
    // prefix, so this request had none to read and lost nothing.
    kind = "PREFIX_TOO_SHORT";
    summary =
      `The previous prompt (${fmtInt(expectedCacheable)} tokens) was below the model's minimum cacheable length ` +
      `(${fmtInt(minCacheTokensGivenWrite(currModel, currUsage))} tokens), so it left no cached prefix to read.`;
  } else if (locationReason && verdict && prevPolicy) {
    kind = "TTL_EXPIRED";
    ttlUncertain = true;
    summary =
      `${gapText}, past the ${formatTtl(verdict === "expired" ? prevPolicy.maxMs : prevPolicy.minMs)} ${provider} cache TTL ` +
      `of the previous prefix, so it most likely expired. Uncertain: ` +
      (serverSide
        ? `${SERVER_SIDE_TEXT}, so an edit could also explain the miss.`
        : `location unavailable (${locationReason}), the prompts could not be compared, so an edit could also explain the miss.`);
  } else if (located.section === "tools") {
    const prevTools = extractToolNames(provider, prevObj);
    const currTools = extractToolNames(provider, currObj);
    if (sameMultisetDifferentOrder(prevTools, currTools)) {
      kind = "TOOL_REORDER";
      summary = lead(`Tool definitions reordered at ${where}. Enable --heal to sort tools deterministically.`);
    } else {
      kind = "TOOL_MUTATED";
      summary = lead(`Tool schema or description mutated at ${where}.`);
    }
  } else if (located.section === "system") {
    kind = "VOLATILE_SYSTEM";
    summary = lead(`System prompt changed at ${where}. Check for timestamps, UUIDs, or dynamic state.`);
  } else if (located.section === "history") {
    kind = "HISTORY_MUTATED";
    summary = lead(`Earlier conversation history mutated at ${where}.`);
  } else if (located.appendOnly) {
    // The cached prefix is byte-identical; the miss came from outside the request body.
    if (verdict === "expired" && prevPolicy) {
      kind = "TTL_EXPIRED";
      ttlUncertain = !policyKnown || startEstimated || currStartMissing || prevCacheUnconfirmed;
      summary = `Prefix bytes matched, but ${gapText} (>${formatTtl(prevPolicy.maxMs)} ${provider} cache TTL of the previous prefix).`;
      if (prevWritesZeroReported) {
        summary += ` Uncertain: the previous request reported no cache reads and zero cache writes, so whether it left a cached prefix is unknown.`;
      } else if (prevWritesUnreported) {
        summary += ` Uncertain: the previous request reported no cache reads and no cache-write count.`;
      } else if (prevProvenanceMissing) {
        summary += prevUsage.reported
          ? ` Uncertain: the previous request reported no cache reads or writes, and not every cache counter was reported.`
          : ` Uncertain: the previous request reported no cache reads or writes, and which counters it reported was not recorded.`;
      } else if (currStartMissing || startEstimated) {
        summary += " Uncertain: the elapsed time is estimated.";
      }
    } else if (verdict === "partly_expired" && prevPolicy) {
      kind = "TTL_EXPIRED";
      ttlUncertain = true;
      summary = lead(
        `Prefix bytes matched, but ${gapText}: past the ${formatTtl(prevPolicy.minMs)} lifetime of part of the cached prefix ` +
          `(its breakpoints mix ${formatTtl(prevPolicy.minMs)} and ${formatTtl(prevPolicy.maxMs)} lifetimes), so the ` +
          `shorter-lived part likely expired. Uncertain: the provider does not report which breakpoint it served.`
      );
    } else if (isLocal) {
      const dropped = comparableTokens > 0 && currUsage.cacheReadTokens < comparableTokens * LOCAL_DROPPED_FRACTION;
      if (dropped) {
        kind = "SLOT_EVICTED";
        summary =
          "Prefix bytes matched, but the local server reused almost nothing from its cache. Local servers have no TTL: " +
          "the KV slot was most likely taken by another request, the server restarted, or the cache was evicted. " +
          "Pin the session to one slot (llama.cpp id_slot) or give each agent its own slot (--parallel).";
      } else {
        summary = lead(
          "Prefix bytes matched, but the local server re-read part of the cached prompt. " +
            "Likely causes: the context window filled and shifted, or the chat template renders earlier turns differently once new ones are added."
        );
      }
    } else if (provider === "anthropic") {
      kind = "LOOKBACK_MISS";
      summary = lead(
        "Prefix bytes matched, but the cache covered less of the prompt than before. " +
          "Put a cache_control breakpoint on the last message; Anthropic only looks back 20 content blocks from each breakpoint."
      );
    } else if (provider === "openai") {
      summary = lead(
        "Prefix bytes matched, but OpenAI did not serve it from cache. " +
          "Implicit caching routes by a hash of the first tokens; set prompt_cache_key to keep a session on one cache."
      );
    } else {
      summary = lead(`Prefix bytes matched, but the implicit cache was not used (best effort on ${provider}).`);
    }
  }

  // Hybrid / recurrent attention: llama.cpp cannot roll those layers back to a partial prefix,
  // so any change throws away the whole cache even when most of the prompt is unchanged.
  if (
    isLocal &&
    located.section !== null &&
    kind !== "MODEL_CHANGED" &&
    currUsage.cacheReadTokens === 0 &&
    expectedCacheable > 0 &&
    located.stablePrefixBytes >= HYBRID_MIN_STABLE_BYTES
  ) {
    fullReprocess = true;
    summary +=
      ` The server reused 0 tokens although about ${fmtInt(located.stablePrefixBytes)} bytes before the change were identical:` +
      " this is how hybrid or recurrent-attention models (Qwen 3.5, Qwen 4 and similar) behave in llama.cpp, so any change re-reads the whole prompt. Keep the prefix byte-stable.";
  }

  summary += (kind === "PREFIX_TOO_SHORT" ? "" : reread) + notes;

  return {
    ...base,
    ...extras,
    kind,
    summary,
    wastedUsd: kind === "PREFIX_TOO_SHORT" || wastedTokens === 0 ? 0 : wastedUsd,
    wastedTokens: kind === "PREFIX_TOO_SHORT" ? 0 : wastedTokens,
    wastedMs: kind === "PREFIX_TOO_SHORT" ? null : wastedMs,
    ...(fullReprocess ? { fullReprocess: true } : {}),
    ...(kind === "TTL_EXPIRED" && ttlUncertain ? { ttlUncertain: true } : {}),
  };
}
