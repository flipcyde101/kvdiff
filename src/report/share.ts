/**
 * Shareable session reports (`kvdiff report --format md|html`).
 *
 * A share report is built from a redacted model: it never holds prompt or response text, request
 * bodies, the session label or command, endpoints, hostnames, file paths or keys. Model names are
 * kept only when they are recognised public model names; generated prose is never carried over.
 * Raw diff excerpts are added only with --include-excerpts, and such a report is then marked as
 * not redacted everywhere (artifact, CLI line, receipt). Renderers read the model only.
 */
import { lookupModelPricingInfo, PRICING_AS_OF } from "../pricing.js";
import type { CacheDiagnosis, CostUncertaintyReason, LocationUnavailableReason, SessionSummary, TurnSummary } from "../types.js";
import {
  BASELINE_INFERRED_LABEL,
  costUncertainNote,
  evidenceGapsText,
  formatTokens,
  formatUsd,
  generationStatusText,
  messageCountsText,
  possibleCompactionFacts,
  possibleCompactionsText,
  possibleCompactionTurnIndexes,
  sessionRecacheIsUpperBound,
  sessionWastedLabel,
  splitHealNotes,
  UPPER_BOUND_PREFIX,
  LOWER_BOUND_PREFIX,
  formatUsdLowerBound,
  formatUsdUpperBound,
  lossIsLowerBound,
  usageConflictLines,
} from "./measure-labels.js";

export { formatUsd };

/**
 * 2: `redacted` is false and `excerpts` is "raw" for a report made with --include-excerpts;
 * `excerptCount` added. 1 always said `redacted: true`.
 */
export const SHARE_EXPORT_SCHEMA_VERSION = 2 as const;
export const BACKLINK_URL = "https://github.com/flipcyde101/kvdiff";
export const BACKLINK_TEXT = "github.com/flipcyde101/kvdiff";

export type ShareFormat = "md" | "html";

/** Stable error codes for share exports. */
export type ShareErrorCode = "session_not_found" | "excerpts_unavailable" | "output_exists" | "write_failed" | "publish_unsupported";

export class ShareReportError extends Error {
  constructor(
    readonly code: ShareErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "ShareReportError";
  }

  toJSON(): Record<string, unknown> {
    return { code: this.code, message: this.message, ...this.details };
  }
}

/** Plain names for the diagnosis kinds kvdiff knows (mirrors ui/src/labels.ts KIND_LABEL). */
const KIND_LABEL: Record<string, string> = {
  NONE: "Cache hit",
  FIRST_TURN: "Warm-up",
  TOOL_REORDER: "Tool order changed",
  TOOL_MUTATED: "Tool definition changed",
  VOLATILE_SYSTEM: "System prompt changed",
  TTL_EXPIRED: "Cache expired",
  LOOKBACK_MISS: "Outside lookback window",
  SLOT_EVICTED: "Server slot evicted",
  PREFIX_TOO_SHORT: "Prefix too short to cache",
  MODEL_CHANGED: "Model changed",
  HISTORY_MUTATED: "History rewritten",
  USAGE_UNAVAILABLE: "No usage reported",
  UNKNOWN: "Unexplained miss",
  COMPACTED: "Context compacted",
};

/** FIRST_TURN with look-alike earlier requests but no proven parent (mirrors the UI label). */
const BASELINE_UNRELIABLE_LABEL = "No reliable comparison turn";

function turnLabel(d: CacheDiagnosis): string {
  if (d.kind === "FIRST_TURN" && d.baselineUnreliable) return BASELINE_UNRELIABLE_LABEL;
  const kind = safeKindName(d.kind as string);
  return KIND_LABEL[kind] ?? kind;
}

/** Why a break has no byte offset or JSON path. */
function locationNoteFor(reason: LocationUnavailableReason): string {
  return reason === "server_side_history"
    ? "server-side history (Responses API): not byte-comparable"
    : `location unavailable (${reason})`;
}

function isBreakKind(kind: string): boolean {
  // COMPACTED is an expected one-time re-cache, counted apart from breaks (as in the session summary).
  return kind !== "NONE" && kind !== "FIRST_TURN" && kind !== "USAGE_UNAVAILABLE" && kind !== "COMPACTED";
}

/**
 * Object keys that come from provider request schemas or JSON Schema, not from user text. Any other
 * key in a JSON path (a tool's property name, a metadata key, ...) is replaced with "[…]".
 */
const SCHEMA_KEYS = new Set([
  // Anthropic Messages
  "model", "system", "messages", "tools", "tool_choice", "role", "content", "type", "text", "name",
  "description", "input_schema", "cache_control", "ttl", "metadata", "max_tokens", "stop_sequences",
  "temperature", "top_p", "top_k", "stream", "thinking", "budget_tokens", "source", "media_type", "data",
  "id", "input", "tool_use_id", "is_error", "citations", "signature", "url", "file_id",
  // OpenAI chat / responses / completions
  "prompt", "instructions", "function", "functions", "parameters", "arguments", "tool_calls", "call_id",
  "output", "strict", "response_format", "reasoning", "effort", "summary", "previous_response_id",
  "prompt_cache_key", "prompt_cache_retention", "user", "store", "include", "max_output_tokens",
  "max_completion_tokens", "parallel_tool_calls", "seed", "n", "stop", "logprobs", "image_url", "detail",
  "refusal", "audio", "modalities", "json_schema", "schema", "format",
  // Gemini
  "contents", "parts", "systemInstruction", "system_instruction", "functionDeclarations",
  "function_declarations", "functionCall", "functionResponse", "response", "generationConfig",
  "generation_config", "toolConfig", "tool_config", "functionCallingConfig", "safetySettings",
  "cachedContent", "inlineData", "fileData", "mimeType", "thinkingConfig",
  // JSON Schema
  "properties", "items", "required", "enum", "additionalProperties", "anyOf", "oneOf", "allOf", "not",
  "$ref", "$defs", "definitions", "default", "title", "minimum", "maximum", "minLength", "maxLength",
  "pattern", "const", "examples", "nullable", "minItems", "maxItems",
]);

const REDACTED_KEY = "[…]";

/**
 * Keep a JSON path's indexes and known schema keys; every other key becomes "[…]". Anything that
 * does not parse as a JSON path is cut at that point. `$.tools[9].name` stays as it is.
 */
export function redactJsonPath(path: string | null | undefined): string | null {
  if (path === null || path === undefined) return null;
  if (!path.startsWith("$")) return `$${REDACTED_KEY}`;
  let out = "$";
  let i = 1;
  while (i < path.length) {
    const rest = path.slice(i);
    let m: RegExpExecArray | null;
    if ((m = /^\.([A-Za-z_$][A-Za-z0-9_$]*)/.exec(rest))) {
      out += SCHEMA_KEYS.has(m[1]) ? `.${m[1]}` : REDACTED_KEY;
    } else if ((m = /^\[(\d+)\]/.exec(rest))) {
      out += `[${m[1]}]`;
    } else if ((m = /^\[("(?:[^"\\]|\\.)*")\]/.exec(rest))) {
      let key: string | null = null;
      try {
        key = JSON.parse(m[1]) as string;
      } catch {
        key = null;
      }
      out += key !== null && SCHEMA_KEYS.has(key) && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `.${key}` : REDACTED_KEY;
    } else {
      return out + REDACTED_KEY;
    }
    i += m[0].length;
  }
  return out;
}

/** Heal notes kvdiff writes, with any value they carry dropped. Unknown notes are not repeated. */
function redactHealNote(note: string): string {
  // H8: a skipped heal names the reason by schema path in the UI; a share keeps only the fact.
  // C06: a neutral label, because the reason may also be a valid operation kvdiff does not heal.
  if (splitHealNotes([note]).skipped.length > 0) return "heal skipped";
  const reorder = /^reordered (\d+) (tool definitions|Gemini function declarations) by name$/.exec(note);
  if (reorder) return `reordered ${reorder[1]} ${reorder[2]} by name`;
  if (note === "pinned volatile system timestamp to baseline") return note;
  if (note.startsWith("injected stable prompt_cache_key")) return "injected stable prompt_cache_key";
  return "other request change";
}

/**
 * The note for a diagnosis kind this renderer has no plain name for. Its generated summary can
 * quote hostnames, paths or prompt words in forms no scrubber can recognise, so it is never used.
 */
export const UNKNOWN_KIND_NOTE =
  "A cache miss of a kind this kvdiff version has no name for. Open the session in kvdiff's local UI for details.";

/** A kind name from a newer kvdiff is shown only in its enum form; anything else is replaced. */
function safeKindName(kind: string): string {
  return /^[A-Z][A-Z0-9_]{0,39}$/.test(kind) ? kind : "UNRECOGNISED_KIND";
}

export const LOCAL_MODEL_LABEL = "local model";
export const UNLISTED_MODEL_LABEL = "unlisted model";

/**
 * The model name a share may show. Only a recognised public model name (an exact or dated id in
 * kvdiff's pricing table) is kept. Local inference becomes "local model"; any other id (a private
 * deployment name, a gateway alias, a relative or absolute path) becomes "unlisted model", since
 * whether its form is public cannot be known.
 */
export function publicModelLabel(model: string, provider: string): string {
  const m = (model ?? "").trim();
  if (provider === "local-openai") return LOCAL_MODEL_LABEL;
  // No provider: a public name served through a gateway is still a public name.
  const info = lookupModelPricingInfo(m);
  if (info.tier === "local") return LOCAL_MODEL_LABEL;
  if (info.family !== null && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(m)) return m;
  return UNLISTED_MODEL_LABEL;
}

const fmtInt = formatTokens;

function fmtSeconds(ms: number): string {
  return ms >= 10_000 ? `${(ms / 1000).toFixed(0)} s` : `${(ms / 1000).toFixed(1)} s`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "under 1 min", "42 min", "3 h 5 min", "4 days". */
export function formatSpan(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 1) return "under 1 min";
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) {
    const h = Math.floor(min / 60);
    const rest = min % 60;
    return rest > 0 ? `${h} h ${rest} min` : `${h} h`;
  }
  return plural(Math.round(min / 1440), "day");
}

export function defaultShareFileName(sessionId: string, format: ShareFormat): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "session";
  return `kvdiff-report-${safe}.${format}`;
}

export interface ShareExcerpt {
  prev: string;
  curr: string;
}

export interface ShareBreak {
  turn: number;
  /** The diagnosis kind in enum form ("UNRECOGNISED_KIND" when it is not one). */
  kind: string;
  /** Plain name, or the kind when kvdiff's renderer does not know it. */
  label: string;
  knownKind: boolean;
  /** UNKNOWN_KIND_NOTE for kinds without a plain name; null otherwise. Never generated prose. */
  note: string | null;
  byteOffset: number | null;
  jsonPath: string | null;
  /** Why there is no location, e.g. "location unavailable (pruned)". */
  locationNote: string | null;
  /** Tokens re-read; null when the diagnosis has no token figure. */
  tokens: number | null;
  /** "41,200 tok", or "unknown" without a figure. */
  tokensText: string;
  costText: string;
  costUnknown: boolean;
  /**
   * Measurement qualifiers the UI shows for this turn: an incomplete generation (partial usage,
   * not counted in the session totals) and the assumptions its cost rests on.
   */
  qualifiers: string[];
  /** The comparison turn is not a proven ancestor (diagnosis.baselineInferred); shown by the location. */
  baselineInferred: boolean;
  excerpt: ShareExcerpt | null;
  excerptNote: string | null;
  /**
   * With --include-excerpts only: the excerpt was saved by an older build without recording the
   * turn it was cut from (diagnosis.excerptProvenance "unverified"); null otherwise.
   */
  excerptSourceNote: string | null;
}

export interface ShareKindRow {
  kind: string;
  label: string;
  count: number;
  /** "45,200 tok", "41,200 tok + 1 unknown", or "unknown". */
  tokensText: string;
  lostText: string;
  /** A04: the pricing qualifications of the kind's breaks ("approximate: ..."), as on each break. */
  qualifiers: string[];
}

export interface ShareTurnBar {
  turn: number;
  /** 0..1, or null for warm-ups, unreliable comparisons and turns without measured usage. */
  hitRate: number | null;
  /**
   * hit / break: a measured turn. compaction: an expected re-cache, neutral. warmup: a first turn.
   * nocompare: no proven parent, nothing compared. partial: an incomplete generation, its rate
   * from partial counters. unmeasured: no usage.
   */
  state: "hit" | "break" | "compaction" | "warmup" | "nocompare" | "partial" | "unmeasured";
  label: string;
  /** A04: an incomplete generation, whatever the state (a warm-up or unmeasured turn can be one). */
  incomplete: boolean;
}

export interface ShareModel {
  version: string;
  pricingAsOf: string;
  providers: string[];
  models: string[];
  turnCount: number;
  day: string | null;
  span: string | null;
  hitRate: string;
  hitRateNote: string;
  breakCount: number;
  compactionCount: number;
  /**
   * The compactions' one-time re-cache, kept out of `lost`: dollars, tokens for a $0 re-cache,
   * "unknown" when a compaction's price is unknown, null without compactions. "at most" in front
   * when the totals are upper bounds (see sessionRecacheIsUpperBound).
   */
  compactionRecache: string | null;
  /**
   * Turns that carry a possible-compaction note: shaped like a compaction, not confirmed as one, so
   * neither `compactionCount` nor `compactionRecache` includes them. Turn numbers only.
   */
  possibleCompactionTurns: number[];
  /** FIRST_TURN turns with no proven parent: nothing was compared, so no location exists. */
  unreliableBaselineTurns: number[];
  /** Of those, the turns whose bounded ancestor search stopped with candidates unread. */
  truncatedBaselineSearchTurns: number[];
  spend: { value: string; note: string | null };
  lost: { value: string; note: string | null };
  lostIsMoney: boolean;
  /** Turns whose loss to misses is unknown (SessionSummary.wasteUnknownTurnCount; 0 when absent). */
  wasteUnknownTurnCount: number;
  kinds: ShareKindRow[];
  breaks: ShareBreak[];
  bars: ShareTurnBar[];
  healNotes: Array<{ turn: number; notes: string[] }>;
  /** Incomplete generations; the session totals (hit rate, breaks, losses) leave them out. */
  incompleteTurns: Array<{ turn: number; status: string }>;
  /** One line on the incomplete generations, or null without any. */
  incompleteNote: string | null;
  /**
   * Turns whose provider counters contradict each other (usage.conflicts): unmeasured, with the
   * reported and used values. Numbers and fixed words only.
   */
  usageConflicts: Array<{ turn: number; text: string }>;
  excerptsIncluded: boolean;
  /** "raw" when --include-excerpts copied prompt text in; such a report is not redacted. */
  excerpts: "none" | "raw";
  /** Breaks that carry an excerpt. */
  excerptCount: number;
  /** False when the report holds raw prompt excerpts. */
  redacted: boolean;
  redactionNote: string;
}

export interface ShareOptions {
  includeExcerpts: boolean;
  version: string;
}

const EXCERPT_MAX = 400;

function clip(s: string): string {
  return s.length > EXCERPT_MAX ? `${s.slice(0, EXCERPT_MAX - 1)}…` : s;
}

function isIncomplete(t: TurnSummary): boolean {
  return generationStatusText(t.generationStatus) !== null;
}

/** Union of the cost assumptions of the given turns, as one "approximate: …" note. */
function approxNote(turns: TurnSummary[]): string | null {
  return costUncertainNote(turns.flatMap((t) => t.costUncertainReasons ?? []));
}

/** "~" in front of a dollar figure that rests on assumptions. */
function approx(value: string, isApprox: boolean): string {
  return isApprox && value.startsWith("$") ? `~${value}` : value;
}

function joinNotes(...notes: Array<string | null>): string | null {
  const list = notes.filter((n): n is string => Boolean(n));
  return list.length > 0 ? list.join(" · ") : null;
}

function spendText(s: SessionSummary, turns: TurnSummary[]): { value: string; note: string | null } {
  if (s.turnCount === 0) return { value: "$0", note: null };
  if (s.knownCostUsd === null) {
    return { value: "Price unknown", note: `${plural(s.unpricedTurnCount, "turn")} without a known price` };
  }
  const uncertain = turns.filter((t) => t.costUsd !== null && (t.costUncertainReasons?.length ?? 0) > 0);
  const assumed = approxNote(uncertain);
  const assumedNote = assumed ? `${assumed} (${plural(uncertain.length, "turn")})` : null;
  if (s.unpricedTurnCount > 0) {
    const coverage = s.priceCoverage === null ? "" : ` · ${Math.round(s.priceCoverage * 100)}% of turns priced`;
    return {
      value: approx(`${formatUsd(s.knownCostUsd)} known`, assumed !== null),
      note: joinNotes(`+ ${plural(s.unpricedTurnCount, "unpriced turn")}${coverage}`, assumedNote),
    };
  }
  if (s.localTurnCount === s.turnCount && s.knownCostUsd === 0) return { value: "$0 · local", note: "Local inference" };
  return { value: approx(formatUsd(s.knownCostUsd), assumed !== null), note: assumedNote };
}

/** The shared availability-aware loss figure (as in the UI), qualified when it rests on assumptions. */
function lostText(s: SessionSummary, countedBreaks: TurnSummary[]): { value: string; note: string | null; money: boolean } {
  const label = sessionWastedLabel(s);
  const assumed = approxNote(countedBreaks.filter((t) => t.diagnosis.wastedUsd !== null && t.diagnosis.wastedUsd > 0));
  return {
    value: approx(label.value, assumed !== null),
    note: joinNotes(label.unpricedNote, assumed),
    money: s.knownWastedUsd !== null && s.knownWastedUsd > 0,
  };
}

function recacheText(s: SessionSummary): string | null {
  if ((s.compactionCount ?? 0) <= 0) return null;
  const usd = s.compactionRecacheUsd;
  if (usd === null || usd === undefined) return "unknown";
  const tokens = s.compactionRecacheTokens ?? 0;
  // An upper bound of the compactions' own share when new items followed a summary.
  const bound = sessionRecacheIsUpperBound(s) ? UPPER_BOUND_PREFIX : "";
  // 8A06: a bound is rounded up, so the figure shown still bounds the share.
  const dollars = bound ? formatUsdUpperBound(usd) : formatUsd(usd);
  return `${bound}${usd > 0 || tokens <= 0 ? dollars : `${fmtInt(tokens)} tok`}`;
}

function breakCost(t: TurnSummary): { text: string; unknown: boolean } {
  const d = t.diagnosis;
  const time = typeof d.wastedMs === "number" && d.wastedMs > 0 ? ` · ${fmtSeconds(d.wastedMs)}` : "";
  if (d.wastedUsd === null) return { text: `price unknown${time}`, unknown: true };
  if (t.costStatus === "local") return { text: `$0 · local${time}`, unknown: false };
  // Partial counters or a cost that rests on assumptions: approximate, as in the UI.
  const isApprox = isIncomplete(t) || (t.costUncertainReasons?.length ?? 0) > 0;
  // A proven kept-prefix shortfall is a minimum: "at least", rounded down.
  const dollars = lossIsLowerBound(d) ? `${LOWER_BOUND_PREFIX}${formatUsdLowerBound(d.wastedUsd)}` : formatUsd(d.wastedUsd);
  return { text: approx(d.wastedUsd > 0 ? dollars : "$0", isApprox), unknown: false };
}

function breakQualifiers(t: TurnSummary): string[] {
  const out: string[] = [];
  const status = generationStatusText(t.generationStatus);
  if (status) out.push(`${status}: partial usage, not counted in the session totals`);
  const possible = possibleCompactionFacts(t.diagnosis);
  if (possible) {
    const counts = messageCountsText(possible);
    const gaps = evidenceGapsText(possible.evidenceGaps);
    // An incomplete generation is listed but not counted (see above), so it was not counted as a miss.
    const accounting = isIncomplete(t) ? "not an expected re-cache" : "counted as an ordinary miss";
    out.push(`possible compaction${counts ? ` (${counts})` : ""}, evidence partial${gaps ? `: ${gaps}` : ""}; ${accounting}`);
  }
  const assumed = costUncertainNote(t.costUncertainReasons);
  if (assumed) out.push(assumed);
  return out;
}

function tokensText(n: number | null): string {
  return n === null ? "unknown" : `${fmtInt(n)} tok`;
}

/**
 * Build the redacted model a share report is rendered from. Throws ShareReportError
 * "excerpts_unavailable" when excerpts are requested for breaks recorded in privacy mode.
 */
export function buildShareModel(
  report: { session: SessionSummary; turns: TurnSummary[] },
  opts: ShareOptions
): ShareModel {
  const { session: s, turns } = report;
  const breakTurns = turns.filter((t) => isBreakKind(t.diagnosis.kind));

  if (opts.includeExcerpts) {
    const privacy = breakTurns.filter((t) => t.diagnosis.excerptRedacted === "privacy").map((t) => t.turnIndex);
    if (privacy.length > 0) {
      throw new ShareReportError(
        "excerpts_unavailable",
        `--include-excerpts: ${plural(privacy.length, "break")} (turn ${privacy.join(", ")}) were recorded in privacy mode ` +
          `(--no-store-body), so no excerpt exists. Run without --include-excerpts.`,
        { turns: privacy }
      );
    }
  }

  const uniq = (xs: string[]) => [...new Set(xs)];
  const first = turns[0];
  const last = turns[turns.length - 1];
  const startMs = first ? first.timestampMs : s.createdAtMs;
  // The session totals leave incomplete generations out; the kind totals and loss qualifier follow.
  const countedBreaks = breakTurns.filter((t) => !isIncomplete(t));
  const lost = lostText(s, countedBreaks);
  const incompleteTurns = turns
    .filter(isIncomplete)
    .map((t) => ({ turn: t.turnIndex, status: generationStatusText(t.generationStatus) ?? "incomplete" }));

  const kinds = new Map<
    string,
    { kind: string; label: string; count: number; tokens: number; unknownTokens: number; known: number | null; unpriced: number; reasons: CostUncertaintyReason[] }
  >();
  for (const t of countedBreaks) {
    const k = safeKindName(t.diagnosis.kind as string);
    const row = kinds.get(k) ?? { kind: k, label: KIND_LABEL[k] ?? k, count: 0, tokens: 0, unknownTokens: 0, known: null, unpriced: 0, reasons: [] };
    row.count += 1;
    row.reasons.push(...(t.costUncertainReasons ?? []));
    if (typeof t.diagnosis.wastedTokens === "number") row.tokens += t.diagnosis.wastedTokens;
    else row.unknownTokens += 1;
    if (t.diagnosis.wastedUsd === null) row.unpriced += 1;
    else row.known = (row.known ?? 0) + t.diagnosis.wastedUsd;
    kinds.set(k, row);
  }

  const breaks = breakTurns.map((t): ShareBreak => {
    const d = t.diagnosis;
    const kind = safeKindName(d.kind as string);
    const knownKind = kind in KIND_LABEL;
    const cost = breakCost(t);
    // Nothing was compared byte by byte: a share never shows an offset, path or excerpt then.
    const noLocation = Boolean(d.locationUnavailable || d.baselineUnreliable);
    let excerpt: ShareExcerpt | null = null;
    let excerptNote: string | null = null;
    let excerptSourceNote: string | null = null;
    if (opts.includeExcerpts) {
      if (d.excerptRedacted === "pruned") excerptNote = "excerpt pruned";
      else if (noLocation || (!d.prevSnippet && !d.currSnippet)) excerptNote = "no excerpt";
      else {
        excerpt = { prev: clip(d.prevSnippet), curr: clip(d.currSnippet) };
        if (d.excerptProvenance === "unverified") excerptSourceNote = "excerpt source turn not recorded (older kvdiff build)";
      }
    }
    const tokens = typeof d.wastedTokens === "number" ? d.wastedTokens : null;
    return {
      turn: t.turnIndex,
      kind,
      label: KIND_LABEL[kind] ?? kind,
      knownKind,
      note: knownKind ? null : UNKNOWN_KIND_NOTE,
      byteOffset: noLocation ? null : d.byteOffset,
      jsonPath: noLocation ? null : redactJsonPath(d.jsonPath),
      locationNote: d.locationUnavailable
        ? locationNoteFor(d.locationUnavailable)
        : d.baselineUnreliable
          ? BASELINE_UNRELIABLE_LABEL.toLowerCase()
          : null,
      tokens,
      tokensText: tokensText(tokens),
      costText: cost.text,
      costUnknown: cost.unknown,
      qualifiers: breakQualifiers(t),
      baselineInferred: d.baselineInferred === true,
      excerpt,
      excerptNote,
      excerptSourceNote,
    };
  });
  const excerptCount = breaks.filter((b) => b.excerpt !== null).length;
  const raw = opts.includeExcerpts;

  return {
    version: opts.version,
    pricingAsOf: PRICING_AS_OF,
    providers: uniq(turns.map((t) => t.provider)),
    models: uniq(turns.map((t) => publicModelLabel(t.model, t.provider))),
    turnCount: s.turnCount,
    day: Number.isFinite(startMs) && startMs > 0 ? new Date(startMs).toISOString().slice(0, 10) : null,
    span: first && last ? formatSpan(last.timestampMs - first.timestampMs) : null,
    hitRate: s.weightedCacheHitRate === null ? "n/a" : `${Math.round(s.weightedCacheHitRate * 100)}%`,
    hitRateNote:
      s.weightedCacheHitRate === null
        ? "no measured turn after warm-up"
        : `token-weighted over ${plural(s.hitRateTurnCount, "turn")} after warm-up`,
    breakCount: s.breakCount,
    compactionCount: s.compactionCount ?? 0,
    compactionRecache: recacheText(s),
    possibleCompactionTurns: possibleCompactionTurnIndexes(turns),
    unreliableBaselineTurns: turns
      .filter((t) => t.diagnosis.kind === "FIRST_TURN" && t.diagnosis.baselineUnreliable)
      .map((t) => t.turnIndex),
    truncatedBaselineSearchTurns: turns
      .filter((t) => t.diagnosis.kind === "FIRST_TURN" && t.diagnosis.baselineUnreliable && t.diagnosis.baselineSearchTruncated)
      .map((t) => t.turnIndex),
    spend: spendText(s, turns),
    lost: { value: lost.value, note: lost.note },
    wasteUnknownTurnCount: s.wasteUnknownTurnCount ?? 0,
    lostIsMoney: lost.money,
    kinds: [...kinds.values()]
      .sort((a, b) => b.count - a.count || b.tokens - a.tokens)
      .map(({ known, unpriced, tokens, unknownTokens, reasons, ...row }) => {
        const assumed = costUncertainNote(reasons);
        return {
          ...row,
          tokensText:
            unknownTokens === row.count ? "unknown" : `${fmtInt(tokens)} tok${unknownTokens > 0 ? ` + ${unknownTokens} unknown` : ""}`,
          lostText:
            known === null
              ? "price unknown"
              : `${approx(formatUsd(known), assumed !== null)}${unpriced > 0 ? ` known + ${unpriced} unpriced` : ""}`,
          qualifiers: assumed ? [assumed] : [],
        };
      }),
    breaks,
    bars: turns.map((t): ShareTurnBar => {
      const d = t.diagnosis;
      const k = d.kind as string;
      const label = turnLabel(d);
      const incomplete = isIncomplete(t);
      if (k === "FIRST_TURN") {
        // No proven parent: nothing was compared, so it is not a warm-up either.
        return { turn: t.turnIndex, hitRate: null, state: d.baselineUnreliable ? "nocompare" : "warmup", label, incomplete };
      }
      if (k === "USAGE_UNAVAILABLE" || d.cacheHitRate === null) {
        return { turn: t.turnIndex, hitRate: null, state: "unmeasured", label, incomplete };
      }
      if (incomplete) return { turn: t.turnIndex, hitRate: d.cacheHitRate, state: "partial", label, incomplete };
      if (k === "COMPACTED") return { turn: t.turnIndex, hitRate: d.cacheHitRate, state: "compaction", label, incomplete };
      return { turn: t.turnIndex, hitRate: d.cacheHitRate, state: isBreakKind(k) ? "break" : "hit", label, incomplete };
    }),
    healNotes: turns
      .filter((t) => t.healChanges.length > 0)
      .map((t) => ({ turn: t.turnIndex, notes: uniq(t.healChanges.map(redactHealNote)) })),
    incompleteTurns,
    incompleteNote:
      incompleteTurns.length === 0
        ? null
        : `${plural(incompleteTurns.length, "incomplete generation")} (${incompleteTurns
            .map((x) => `turn ${x.turn}: ${x.status}`)
            .join(", ")}) left out of the hit rate, breaks and losses: partial usage counters.`,
    usageConflicts: turns.flatMap((t) => usageConflictLines(t.usage).map((text) => ({ turn: t.turnIndex, text }))),
    excerptsIncluded: raw,
    excerpts: raw ? "raw" : "none",
    excerptCount,
    redacted: !raw,
    redactionNote: raw
      ? `Not fully redacted: contains raw prompt excerpts (--include-excerpts). The before/after text at ${plural(excerptCount, "break")} is copied from the recorded prompt, clipped to ${EXCERPT_MAX} characters but not scrubbed, so it can hold file paths, hostnames, keys or other private text. Read every excerpt before sharing. The rest of the report follows the redacted-share rules (no other prompt or response text, request bodies or command).`
      : "Redacted share. Left out: prompt and response text, diff excerpts, request bodies, the command, file paths, hostnames and keys. Model names are shown only when they are recognised public names. JSON paths keep indexes and known schema keys only.",
  };
}

// ---------------------------------------------------------------- Markdown

/** Escape text for a GitHub Markdown table cell or paragraph. */
function mdText(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    // `$` too: GitHub reads `$...$` as math. An intraword `_` (prompt_cache_key) is never emphasis.
    .replace(/[\\`*[\]|~$]/g, (c) => `\\${c}`)
    .replace(/_/g, (c, i: number, str: string) => (/[A-Za-z0-9]/.test(str[i - 1] ?? "") && /[A-Za-z0-9]/.test(str[i + 1] ?? "") ? c : "\\_"))
    .replace(/\r?\n|\r/g, " ");
}

/** Text with redacted JSON paths ($.a[1][…]) set as inline code and the rest escaped. */
function mdWithPaths(s: string): string {
  return s
    .split(/(\$[A-Za-z0-9_.[\]…]*)/)
    .map((part, i) => (i % 2 === 1 ? mdCode(part) : mdText(part)))
    .join("");
}

/** Inline code for redacted JSON paths, which only hold `$ . [ ] … digits` and schema keys. */
function mdCode(s: string): string {
  return /^[$.\w[\]…]+$/.test(s) ? `\`${s}\`` : mdText(s);
}

function fence(text: string): string[] {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((r) => r.length));
  const f = "`".repeat(longest + 1);
  return [`${f}text`, text, f];
}

const MD_BREAK_LIMIT = 20;

/** The inferred-baseline label as it sits next to a location. */
export const INFERRED_SHORT = BASELINE_INFERRED_LABEL.toLowerCase();

/** "turn 4: … · those turns are unmeasured" for the counter-conflict row (numbers and fixed words). */
/** "turns 2, 3 (not compared: no proven parent; comparison search stopped early for turn 3)". */
export function unreliableBaselineText(m: Pick<ShareModel, "unreliableBaselineTurns" | "truncatedBaselineSearchTurns">): string {
  const turnsText = (list: number[]) => `${list.length === 1 ? "turn" : "turns"} ${list.join(", ")}`;
  const truncated = m.truncatedBaselineSearchTurns ?? [];
  const stopped = truncated.length > 0 ? `; comparison search stopped early for ${turnsText(truncated)}` : "";
  return `${turnsText(m.unreliableBaselineTurns)} (not compared: no proven parent${stopped})`;
}

export function usageConflictsText(m: Pick<ShareModel, "usageConflicts">): string {
  const turns = new Set(m.usageConflicts.map((c) => c.turn));
  const list = m.usageConflicts.map((c) => `turn ${c.turn}: ${c.text}`).join("; ");
  return `${list} · ${turns.size === 1 ? "that turn is" : "those turns are"} unmeasured (no exact price or hit rate)`;
}

export function renderMarkdown(m: ShareModel): string {
  const lines: string[] = [];
  const title = [m.providers.join(", "), m.models.join(", ")].filter(Boolean).map(mdText).join(" · ");
  lines.push(`### kvdiff cache report${title ? ` · ${title}` : ""}`);
  lines.push("");
  lines.push(`> ${mdText(m.redactionNote)}`);
  lines.push("");
  lines.push("| Session | |");
  lines.push("|---|---|");
  lines.push(`| Provider | ${mdText(m.providers.join(", ") || "none")} |`);
  lines.push(`| Model${m.models.length === 1 ? "" : "s"} | ${mdText(m.models.join(", ") || "none")} |`);
  const when = [m.span ? `over ${m.span}` : "", m.day ? `(${m.day})` : ""].filter(Boolean).join(" ");
  lines.push(`| Turns | ${m.turnCount}${when ? ` ${when}` : ""} |`);
  lines.push(`| Cache hit rate | **${m.hitRate}** ${mdText(m.hitRateNote)} |`);
  lines.push(`| Cache breaks | **${m.breakCount}** |`);
  if (m.compactionCount > 0) lines.push(`| Context compactions | ${m.compactionCount} (expected, not counted as breaks) |`);
  lines.push(`| Spend | ${mdText(m.spend.value)}${m.spend.note ? ` ${mdText(m.spend.note)}` : ""} |`);
  lines.push(`| Lost to misses | **${mdText(m.lost.value)}**${m.lost.note ? ` ${mdText(m.lost.note)}` : ""} |`);
  if (m.compactionRecache !== null) {
    lines.push(`| Compaction re-cache | ${mdText(m.compactionRecache)} (expected, not counted in Lost to misses) |`);
  }
  if (m.possibleCompactionTurns.length > 0) {
    lines.push(`| Possible compactions | ${possibleCompactionsText(m.possibleCompactionTurns)} |`);
  }
  if (m.unreliableBaselineTurns.length > 0) {
    lines.push(`| ${BASELINE_UNRELIABLE_LABEL} | ${unreliableBaselineText(m)} |`);
  }
  if (m.incompleteNote !== null) lines.push(`| Incomplete generations | ${mdText(m.incompleteNote)} |`);
  if (m.usageConflicts.length > 0) lines.push(`| Provider counters disagree | ${mdText(usageConflictsText(m))} |`);

  if (m.kinds.length > 0) {
    lines.push("");
    lines.push(
      `**Breaks by kind:** ${m.kinds
        .map((k) => `${mdText(k.label)} ×${k.count} (${[k.lostText, k.tokensText, ...k.qualifiers].map(mdText).join(", ")})`)
        .join(" · ")}`
    );
  }

  if (m.breaks.length > 0) {
    lines.push("");
    lines.push("| Turn | What broke | Byte | JSON path | Re-read | Cost |");
    lines.push("|---:|---|---:|---|---:|---|");
    for (const b of m.breaks.slice(0, MD_BREAK_LIMIT)) {
      const where =
        (b.locationNote ? mdText(b.locationNote) : b.jsonPath ? mdCode(b.jsonPath) : "–") +
        (b.baselineInferred ? ` · ${mdText(INFERRED_SHORT)}` : "");
      lines.push(
        `| ${b.turn} | ${mdText(b.label)} | ${b.byteOffset === null ? "–" : fmtInt(b.byteOffset)} | ${where} | ${mdText(b.tokensText)} | ${mdText(b.costText)} |`
      );
    }
    if (m.breaks.length > MD_BREAK_LIMIT) lines.push(`| | … and ${m.breaks.length - MD_BREAK_LIMIT} more | | | | |`);
    const qualified = m.breaks.filter((b) => b.qualifiers.length > 0);
    for (const b of qualified.slice(0, MD_BREAK_LIMIT)) lines.push("", `Turn ${b.turn}: ${mdText(b.qualifiers.join("; "))}`);
    if (qualified.length > MD_BREAK_LIMIT) lines.push("", `… and ${qualified.length - MD_BREAK_LIMIT} more qualified turns`);
    const notes = m.breaks.filter((b) => b.note);
    for (const b of notes.slice(0, 5)) lines.push("", `Turn ${b.turn} · ${mdText(b.kind)}: ${mdWithPaths(b.note ?? "")}`);
  }

  // Every requested excerpt, also for breaks past the table's row limit.
  if (m.excerptsIncluded) {
    for (const b of m.breaks) {
      lines.push("");
      lines.push(`<details><summary>Turn ${b.turn} excerpt (raw, not scrubbed)</summary>`);
      lines.push("");
      if (b.excerpt) {
        if (b.excerptSourceNote) lines.push(mdText(b.excerptSourceNote), "");
        lines.push("Before:", "", ...fence(b.excerpt.prev), "", "After:", "", ...fence(b.excerpt.curr));
      } else {
        lines.push(mdText(b.excerptNote ?? "no excerpt"));
      }
      lines.push("", "</details>");
    }
  }

  if (m.healNotes.length > 0) {
    lines.push("");
    const heal = m.healNotes.slice(0, 5).map((h) => `turn ${h.turn}: ${h.notes.map(mdText).join(", ")}`);
    const more = m.healNotes.length > 5 ? ` · and ${m.healNotes.length - 5} more turns` : "";
    lines.push(`**Request healing (--heal):** ${heal.join(" · ")}${more}`);
  }

  lines.push("");
  lines.push(
    `<sub>Prices as of ${m.pricingAsOf} · kvdiff v${mdText(m.version)} · Made with [kvdiff](${BACKLINK_URL}) by CydeWork Labs · [${BACKLINK_TEXT}](${BACKLINK_URL})</sub>`
  );
  return `${lines.join("\n")}\n`;
}

export { renderHtml } from "./share-html.js";
