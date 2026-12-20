/**
 * Shareable session reports (`kvdiff report --format md|html`).
 *
 * A share report is built from a redacted model: it never holds prompt or response text, request
 * bodies, the session label or command, endpoints, hostnames, file paths or keys. Diff excerpts are
 * added only with --include-excerpts. Renderers read the model only, so nothing else can leak.
 */
import { PRICING_AS_OF } from "../pricing.js";
import type { CacheDiagnosis, LocationUnavailableReason, SessionSummary, TurnSummary } from "../types.js";

export const SHARE_EXPORT_SCHEMA_VERSION = 1 as const;
export const BACKLINK_URL = "https://github.com/flipcyde101/kvdiff";
export const BACKLINK_TEXT = "github.com/flipcyde101/kvdiff";

export type ShareFormat = "md" | "html";

/** Stable error codes for share exports. */
export type ShareErrorCode = "session_not_found" | "excerpts_unavailable" | "output_exists" | "write_failed";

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
  return KIND_LABEL[d.kind as string] ?? (d.kind as string);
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
  const reorder = /^reordered (\d+) (tool definitions|Gemini function declarations) by name$/.exec(note);
  if (reorder) return `reordered ${reorder[1]} ${reorder[2]} by name`;
  if (note === "pinned volatile system timestamp to baseline") return note;
  if (note.startsWith("injected stable prompt_cache_key")) return "injected stable prompt_cache_key";
  return "other request change";
}

/**
 * A diagnosis summary for a kind this renderer has no plain name for. It is kvdiff-generated text,
 * but can quote JSON paths, URLs or file paths, so those and every quoted string are scrubbed.
 */
function scrubSummary(summary: string): string {
  const scrubbed = summary
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:home|Users|root|tmp|var|etc|opt|mnt|private)\/)\S*/g, "[path]")
    .replace(/\$(?:\.[A-Za-z_$][A-Za-z0-9_$]*|\[\d+\]|\["(?:[^"\\]|\\.)*"\])*/g, (p) => redactJsonPath(p) ?? "$")
    .replace(/"(?:[^"\\]|\\.)*"/g, '"…"')
    .replace(/\s+/g, " ")
    .trim();
  return scrubbed.length > 240 ? `${scrubbed.slice(0, 239)}…` : scrubbed;
}

/** Model ids stay; a model given as a file path (local servers) keeps its file name only. */
function redactModel(model: string): string {
  const m = model.trim();
  if (/^(?:[A-Za-z]:[\\/]|\\\\|~|\/)/.test(m) || m.includes("\\")) {
    const parts = m.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? "local model";
  }
  return m;
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

export function formatUsd(n: number): string {
  return `$${n.toFixed(n >= 1 ? 2 : 4)}`;
}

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
  kind: string;
  /** Plain name, or the raw kind when kvdiff's renderer does not know it. */
  label: string;
  knownKind: boolean;
  /** Scrubbed generated summary, for kinds without a plain name only. */
  note: string | null;
  byteOffset: number | null;
  jsonPath: string | null;
  /** Why there is no location, e.g. "location unavailable (pruned)". */
  locationNote: string | null;
  tokens: number;
  costText: string;
  costUnknown: boolean;
  excerpt: ShareExcerpt | null;
  excerptNote: string | null;
}

export interface ShareKindRow {
  kind: string;
  label: string;
  count: number;
  tokens: number;
  lostText: string;
}

export interface ShareTurnBar {
  turn: number;
  /** 0..1, or null for warm-ups and turns without measured usage. */
  hitRate: number | null;
  state: "hit" | "break" | "warmup" | "unmeasured";
  label: string;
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
   * "unknown" when a compaction's price is unknown, null without compactions.
   */
  compactionRecache: string | null;
  /** FIRST_TURN turns with no proven parent: nothing was compared, so no location exists. */
  unreliableBaselineTurns: number[];
  spend: { value: string; note: string | null };
  lost: { value: string; note: string | null };
  lostIsMoney: boolean;
  kinds: ShareKindRow[];
  breaks: ShareBreak[];
  bars: ShareTurnBar[];
  healNotes: Array<{ turn: number; notes: string[] }>;
  excerptsIncluded: boolean;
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

function spendText(s: SessionSummary): { value: string; note: string | null } {
  if (s.turnCount === 0) return { value: "$0", note: null };
  if (s.knownCostUsd === null) {
    return { value: "Price unknown", note: `${plural(s.unpricedTurnCount, "turn")} without a known price` };
  }
  if (s.unpricedTurnCount > 0) {
    const coverage = s.priceCoverage === null ? "" : ` · ${Math.round(s.priceCoverage * 100)}% of turns priced`;
    return { value: `${formatUsd(s.knownCostUsd)} known`, note: `+ ${plural(s.unpricedTurnCount, "unpriced turn")}${coverage}` };
  }
  if (s.localTurnCount === s.turnCount && s.knownCostUsd === 0) return { value: "$0 · local", note: "Local inference" };
  return { value: formatUsd(s.knownCostUsd), note: null };
}

function lostText(s: SessionSummary): { value: string; note: string | null; money: boolean } {
  const unknown = s.unpricedWasteTurnCount;
  const known = s.knownWastedUsd ?? 0;
  if (known > 0) {
    return unknown > 0
      ? { value: `${formatUsd(known)} known`, note: `+ ${plural(unknown, "unpriced miss", "unpriced misses")}`, money: true }
      : { value: formatUsd(known), note: null, money: true };
  }
  if (s.totalWastedTokens > 0) {
    return {
      value: `${fmtInt(s.totalWastedTokens)} tok`,
      note: unknown > 0 ? `price unknown for ${plural(unknown, "miss", "misses")}` : "re-read, no dollar loss",
      money: false,
    };
  }
  return { value: "$0", note: null, money: false };
}

function recacheText(s: SessionSummary): string | null {
  if ((s.compactionCount ?? 0) <= 0) return null;
  const usd = s.compactionRecacheUsd;
  if (usd === null || usd === undefined) return "unknown";
  const tokens = s.compactionRecacheTokens ?? 0;
  return usd > 0 || tokens <= 0 ? formatUsd(usd) : `${fmtInt(tokens)} tok`;
}

function breakCost(t: TurnSummary): { text: string; unknown: boolean } {
  const d = t.diagnosis;
  const time = typeof d.wastedMs === "number" && d.wastedMs > 0 ? ` · ${fmtSeconds(d.wastedMs)}` : "";
  if (d.wastedUsd === null) return { text: `price unknown${time}`, unknown: true };
  if (t.costStatus === "local") return { text: `$0 · local${time}`, unknown: false };
  return { text: d.wastedUsd > 0 ? formatUsd(d.wastedUsd) : "$0", unknown: false };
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
  const lost = lostText(s);

  const kinds = new Map<string, ShareKindRow & { known: number | null; unpriced: number }>();
  for (const t of breakTurns) {
    const k = t.diagnosis.kind as string;
    const row = kinds.get(k) ?? { kind: k, label: KIND_LABEL[k] ?? k, count: 0, tokens: 0, lostText: "", known: null, unpriced: 0 };
    row.count += 1;
    row.tokens += t.diagnosis.wastedTokens ?? 0;
    if (t.diagnosis.wastedUsd === null) row.unpriced += 1;
    else row.known = (row.known ?? 0) + t.diagnosis.wastedUsd;
    kinds.set(k, row);
  }

  return {
    version: opts.version,
    pricingAsOf: PRICING_AS_OF,
    providers: uniq(turns.map((t) => t.provider)),
    models: uniq(turns.map((t) => redactModel(t.model))),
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
    unreliableBaselineTurns: turns
      .filter((t) => t.diagnosis.kind === "FIRST_TURN" && t.diagnosis.baselineUnreliable)
      .map((t) => t.turnIndex),
    spend: spendText(s),
    lost: { value: lost.value, note: lost.note },
    lostIsMoney: lost.money,
    kinds: [...kinds.values()]
      .sort((a, b) => b.count - a.count || b.tokens - a.tokens)
      .map(({ known, unpriced, ...row }) => ({
        ...row,
        lostText:
          known === null ? "price unknown" : `${formatUsd(known)}${unpriced > 0 ? ` known + ${unpriced} unpriced` : ""}`,
      })),
    breaks: breakTurns.map((t): ShareBreak => {
      const d = t.diagnosis;
      const kind = d.kind as string;
      const knownKind = kind in KIND_LABEL;
      const cost = breakCost(t);
      // Nothing was compared byte by byte: a share never shows an offset, path or excerpt then.
      const noLocation = Boolean(d.locationUnavailable || d.baselineUnreliable);
      let excerpt: ShareExcerpt | null = null;
      let excerptNote: string | null = null;
      if (opts.includeExcerpts) {
        if (d.excerptRedacted === "pruned") excerptNote = "excerpt pruned";
        else if (noLocation || (!d.prevSnippet && !d.currSnippet)) excerptNote = "no excerpt";
        else excerpt = { prev: clip(d.prevSnippet), curr: clip(d.currSnippet) };
      }
      return {
        turn: t.turnIndex,
        kind,
        label: KIND_LABEL[kind] ?? kind,
        knownKind,
        note: knownKind ? null : scrubSummary(d.summary ?? ""),
        byteOffset: noLocation ? null : d.byteOffset,
        jsonPath: noLocation ? null : redactJsonPath(d.jsonPath),
        locationNote: d.locationUnavailable
          ? locationNoteFor(d.locationUnavailable)
          : d.baselineUnreliable
            ? BASELINE_UNRELIABLE_LABEL.toLowerCase()
            : null,
        tokens: d.wastedTokens ?? 0,
        costText: cost.text,
        costUnknown: cost.unknown,
        excerpt,
        excerptNote,
      };
    }),
    bars: turns.map((t): ShareTurnBar => {
      const k = t.diagnosis.kind as string;
      const label = turnLabel(t.diagnosis);
      if (k === "FIRST_TURN") return { turn: t.turnIndex, hitRate: null, state: "warmup", label };
      if (k === "USAGE_UNAVAILABLE" || t.diagnosis.cacheHitRate === null) {
        return { turn: t.turnIndex, hitRate: null, state: "unmeasured", label };
      }
      return { turn: t.turnIndex, hitRate: t.diagnosis.cacheHitRate, state: isBreakKind(k) ? "break" : "hit", label };
    }),
    healNotes: turns
      .filter((t) => t.healChanges.length > 0)
      .map((t) => ({ turn: t.turnIndex, notes: uniq(t.healChanges.map(redactHealNote)) })),
    excerptsIncluded: opts.includeExcerpts,
    redactionNote: opts.includeExcerpts
      ? "Redacted share, with before/after prompt excerpts at each break (--include-excerpts). Left out: all other prompt and response text, request bodies, the command, file paths, hostnames and keys."
      : "Redacted share. Left out: prompt and response text, diff excerpts, request bodies, the command, file paths, hostnames and keys. JSON paths keep indexes and known schema keys only.",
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
  if (m.unreliableBaselineTurns.length > 0) {
    const list = m.unreliableBaselineTurns;
    lines.push(`| ${BASELINE_UNRELIABLE_LABEL} | ${list.length === 1 ? "turn" : "turns"} ${list.join(", ")} (not compared: no proven parent) |`);
  }

  if (m.kinds.length > 0) {
    lines.push("");
    lines.push(`**Breaks by kind:** ${m.kinds.map((k) => `${mdText(k.label)} ×${k.count} (${mdText(k.lostText)}, ${fmtInt(k.tokens)} tok)`).join(" · ")}`);
  }

  if (m.breaks.length > 0) {
    lines.push("");
    lines.push("| Turn | What broke | Byte | JSON path | Re-read | Cost |");
    lines.push("|---:|---|---:|---|---:|---|");
    for (const b of m.breaks.slice(0, MD_BREAK_LIMIT)) {
      const where = b.locationNote ? mdText(b.locationNote) : b.jsonPath ? mdCode(b.jsonPath) : "–";
      lines.push(
        `| ${b.turn} | ${mdText(b.label)} | ${b.byteOffset === null ? "–" : fmtInt(b.byteOffset)} | ${where} | ${fmtInt(b.tokens)} tok | ${mdText(b.costText)} |`
      );
    }
    if (m.breaks.length > MD_BREAK_LIMIT) lines.push(`| | … and ${m.breaks.length - MD_BREAK_LIMIT} more | | | | |`);
    const notes = m.breaks.filter((b) => b.note);
    for (const b of notes.slice(0, 5)) lines.push("", `Turn ${b.turn} · ${mdText(b.kind)}: ${mdWithPaths(b.note ?? "")}`);
  }

  if (m.excerptsIncluded) {
    for (const b of m.breaks.slice(0, MD_BREAK_LIMIT)) {
      lines.push("");
      lines.push(`<details><summary>Turn ${b.turn} excerpt</summary>`);
      lines.push("");
      if (b.excerpt) {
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
    lines.push(`**Healed (--heal):** ${heal.join(" · ")}${more}`);
  }

  lines.push("");
  lines.push(
    `<sub>Prices as of ${m.pricingAsOf} · kvdiff v${mdText(m.version)} · Made with [kvdiff](${BACKLINK_URL}) by CydeWork Labs · [${BACKLINK_TEXT}](${BACKLINK_URL})</sub>`
  );
  return `${lines.join("\n")}\n`;
}

export { renderHtml } from "./share-html.js";
