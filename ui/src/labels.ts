import type { SessionSummary, TurnSummary } from "./api.js";
import { highlightSnippetAt } from "../../src/diff/highlight.js";
import type { CostUncertaintyReason, LocationUnavailableReason, UsageCounters } from "../../src/types.js";

type Kind = TurnSummary["diagnosis"]["kind"];

/** Plain-language names for each diagnosis, shown in tags and the inspector title. */
export const KIND_LABEL: Record<Kind, string> = {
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
  COMPACTED: "Context compacted",
  USAGE_UNAVAILABLE: "No usage reported",
  UNKNOWN: "Unexplained miss",
};

/** FIRST_TURN with earlier look-alike requests but no proven parent: nothing was compared. */
export const BASELINE_UNRELIABLE_LABEL = "No reliable comparison turn";

/** The name shown in tags and the inspector title: healed, no reliable baseline, or the kind. */
export function turnKindLabel(t: TurnSummary): string {
  if (t.healed) return "Healed";
  if (t.diagnosis.kind === "FIRST_TURN" && t.diagnosis.baselineUnreliable) return BASELINE_UNRELIABLE_LABEL;
  return KIND_LABEL[t.diagnosis.kind];
}

const BODY_UNAVAILABLE: Record<Exclude<LocationUnavailableReason, "server_side_history">, string> = {
  not_stored: "privacy mode keeps no request text",
  evicted: "privacy mode dropped it from the proxy's in-memory cache of recent bodies",
  restarted: "privacy mode, recorded by an earlier kvdiff run (memory does not survive a restart)",
  pruned: "it was cleared by kvdiff prune",
  decode_failed: "the stored compressed body could not be decoded",
  missing: "it is not in the database",
};

/** Why no byte offset, JSON path or excerpt is shown for a diagnosis. */
export function locationUnavailableNote(reason: LocationUnavailableReason): { title: string; detail: string } {
  if (reason === "server_side_history") {
    return {
      title: "Server-side history (Responses API): not byte-comparable",
      detail:
        "This request continues an earlier response (previous_response_id), so OpenAI keeps the history and the request carries only the new input items. kvdiff cannot compare the history byte by byte; the kind and token counts above come from usage and timing. Tool and instruction changes are still located.",
    };
  }
  return {
    title: `Break location unavailable (${reason})`,
    detail: `The baseline turn's request body was not available (${BODY_UNAVAILABLE[reason]}), so kvdiff did not compare bytes. The kind and token counts above come from usage and timing only.`,
  };
}

/** A miss with something to fix. A context compaction is an expected one-time re-cache, not a break. */
export function isBreakTurn(t: TurnSummary): boolean {
  const k = t.diagnosis.kind;
  return k !== "NONE" && k !== "FIRST_TURN" && k !== "USAGE_UNAVAILABLE" && k !== "COMPACTED";
}

export function isCompactedTurn(t: TurnSummary): boolean {
  return t.diagnosis.kind === "COMPACTED";
}

/**
 * How the generation ended, judged apart from the cache diagnosis and healing. Null for a complete
 * generation (and rows recorded before the status existed). The counters of an incomplete one can
 * be partial, so its hit rate and cost are not a full measurement.
 */
export function generationLabel(t: TurnSummary): { text: string; detail: string } | null {
  switch (t.generationStatus) {
    case "provider_error":
      return {
        text: "Provider error",
        detail:
          "The provider reported an error during this generation. Its usage counters can be partial, so the hit rate and cost below are not a complete measurement, and kvdiff never compares later turns against it.",
      };
    case "unterminated":
      return {
        text: "Stream cut off",
        detail:
          "The stream ended before the provider's final event. Its usage counters can be partial, so the hit rate and cost below are not a complete measurement, and kvdiff never compares later turns against it.",
      };
    default:
      return null;
  }
}

export function isIncompleteTurn(t: TurnSummary): boolean {
  return generationLabel(t) !== null;
}

/** Session compactions, counted apart from breaks: an expected one-time re-cache each. */
export function compactionCountLabel(count: number): string | null {
  if (count <= 0) return null;
  return `${count} context ${count === 1 ? "compaction" : "compactions"} (expected)`;
}

export function formatUsd(n: number): string {
  return `$${n.toFixed(n >= 1 ? 2 : 4)}`;
}

export function formatTokens(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

export function formatSeconds(ms: number): string {
  return ms >= 10_000 ? `${(ms / 1000).toFixed(0)} s` : `${(ms / 1000).toFixed(1)} s`;
}

/** Hit rate cell: warm-up and missing usage are not percentages, so they never show a misleading 0%. */
export function hitLabel(t: TurnSummary): { text: string; tone: "muted" | "hot" | "plain" } {
  const k = t.diagnosis.kind;
  if (k === "FIRST_TURN") return { text: "–", tone: "muted" };
  if (k === "USAGE_UNAVAILABLE" || t.diagnosis.cacheHitRate === null) return { text: "n/a", tone: "muted" };
  // An incomplete generation's rate comes from partial counters: approximate and never hot.
  if (isIncompleteTurn(t)) return { text: `~${Math.round(t.diagnosis.cacheHitRate * 100)}%`, tone: "muted" };
  return { text: `${Math.round(t.diagnosis.cacheHitRate * 100)}%`, tone: isBreakTurn(t) ? "hot" : "plain" };
}

/**
 * Cost cell: wasted dollars when the price is known, else re-read tokens and time, else latency.
 * Figures from an incomplete generation are marked approximate with "~".
 */
export function costLabel(t: TurnSummary): string {
  const figure = costFigure(t);
  return figure !== null && isIncompleteTurn(t) ? `~${figure}` : figure ?? `${t.latencyMs} ms`;
}

function costFigure(t: TurnSummary): string | null {
  const d = t.diagnosis;
  if (d.kind === "COMPACTED") {
    if (d.wastedUsd !== null && d.wastedUsd > 0) return `${formatUsd(d.wastedUsd)} re-cache`;
    const rewritten = d.compaction?.rewrittenTokens ?? d.wastedTokens ?? 0;
    if (rewritten > 0) return `${formatTokens(rewritten)} tok re-cache`;
  }
  if (d.wastedUsd !== null && d.wastedUsd > 0) return `${formatUsd(d.wastedUsd)} lost`;
  const tokens = d.wastedTokens ?? 0;
  if (tokens > 0) {
    const time = typeof d.wastedMs === "number" && d.wastedMs > 0 ? ` · ${formatSeconds(d.wastedMs)}` : "";
    return `${formatTokens(tokens)} tok${time}`;
  }
  return null;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

const UNPRICED_REASON: Record<string, string> = {
  unpriced: "no verified rate for this model",
  unmeasured: "usage counters incomplete",
  legacy: "recorded before kvdiff 0.2 without repriceable usage",
};

/** Plain words for the assumptions a known cost rests on (see CostUncertaintyReason). */
export const COST_UNCERTAIN_LABEL: Record<CostUncertaintyReason, string> = {
  CACHE_WRITE_SPLIT_INFERRED: "cache-write 5m/1h split inferred",
  CACHE_WRITE_SPLIT_BELOW_TOTAL: "cache-write buckets below the reported total",
  CACHE_WRITE_SPLIT_ABOVE_TOTAL: "cache-write buckets above the reported total",
  CONTEXT_TIER_INDETERMINATE: "prompt-length price tier uncertain",
  CACHE_WRITE_UNREPORTED: "cache-write premium not reported",
};

/**
 * One turn's cost: dollars, a labelled local $0, or "Price unknown" with the reason. Never a fake $0.
 * A cost that rests on assumptions is approximate ("~") and its note lists them.
 */
export function turnCostLabel(t: TurnSummary): { text: string; note: string | null } {
  if (t.costUsd === null) {
    return { text: "Price unknown", note: UNPRICED_REASON[t.costStatus ?? "legacy"] ?? null };
  }
  if (t.costStatus === "local") return { text: "$0 · local", note: null };
  const notes: string[] = [];
  const reasons = t.costUncertainReasons ?? [];
  if (reasons.length > 0) notes.push(`approximate: ${reasons.map((r) => COST_UNCERTAIN_LABEL[r] ?? r).join(" · ")}`);
  if (isIncompleteTurn(t)) notes.push("partial usage, generation incomplete");
  const approx = reasons.length > 0 ? "~" : "";
  return { text: `${approx}$${t.costUsd.toFixed(4)}`, note: notes.length > 0 ? notes.join("; ") : null };
}

/**
 * The compactions' one-time re-cache, shown apart from the loss to misses: dollars, tokens for a
 * $0 (local) re-cache, "unknown" when a compaction's price is unknown, null without compactions.
 */
export function compactionRecacheLabel(
  s: Pick<SessionSummary, "compactionCount" | "compactionRecacheUsd" | "compactionRecacheTokens">
): string | null {
  if ((s.compactionCount ?? 0) <= 0) return null;
  const usd = s.compactionRecacheUsd;
  const tokens = s.compactionRecacheTokens ?? 0;
  const figure =
    usd === null || usd === undefined
      ? "unknown"
      : usd > 0 || tokens <= 0
        ? formatUsd(usd)
        : `${formatTokens(tokens)} tok`;
  return `+ ${figure} compaction re-cache (expected)`;
}

/**
 * Session spend: "$X known + N unpriced turns", "Price unknown", "$0 · local" or "$X".
 * `value` and `note` fill the stat tile; `text` is the one-line form.
 */
export function sessionSpendLabel(
  s: Pick<SessionSummary, "turnCount" | "knownCostUsd" | "localTurnCount" | "unpricedTurnCount" | "priceCoverage">
): { value: string; note: string | null; text: string } {
  if (s.knownCostUsd === null) {
    const note = s.turnCount > 0 ? `${plural(s.unpricedTurnCount, "turn")} without a known price` : null;
    return { value: s.turnCount > 0 ? "Price unknown" : "$0", note, text: s.turnCount > 0 ? "Price unknown" : "$0" };
  }
  if (s.unpricedTurnCount > 0) {
    const value = `${formatUsd(s.knownCostUsd)} known`;
    const unpriced = `+ ${plural(s.unpricedTurnCount, "unpriced turn")}`;
    const coverage = s.priceCoverage === null ? "" : ` · ${Math.round(s.priceCoverage * 100)}% of turns priced`;
    return { value, note: unpriced + coverage, text: `${value} ${unpriced}` };
  }
  if (s.localTurnCount === s.turnCount && s.knownCostUsd === 0) {
    return { value: "$0 · local", note: "Local inference", text: "$0 · local" };
  }
  const value = formatUsd(s.knownCostUsd);
  return { value, note: null, text: value };
}

/**
 * Lost to misses: known dollars (plus unpriced misses), re-read tokens when no dollar figure exists,
 * "Price unknown" when misses have no figure at all, and "n/a" when no turn has a loss figure.
 * "$0" only for a measured zero.
 */
export function sessionWastedLabel(
  s: Pick<SessionSummary, "knownWastedUsd" | "unpricedWasteTurnCount" | "totalWastedTokens">
): { value: string; unpricedNote: string | null; tone: "muted" | "plain" } {
  const unknown = s.unpricedWasteTurnCount;
  const known = s.knownWastedUsd;
  if (known !== null && known > 0) {
    return unknown > 0
      ? { value: `${formatUsd(known)} known`, unpricedNote: `+ ${plural(unknown, "unpriced miss", "unpriced misses")}`, tone: "plain" }
      : { value: formatUsd(known), unpricedNote: null, tone: "plain" };
  }
  if ((s.totalWastedTokens ?? 0) > 0) {
    return {
      value: `${formatTokens(s.totalWastedTokens)} tok`,
      unpricedNote: unknown > 0 ? `price unknown for ${plural(unknown, "miss", "misses")}` : null,
      tone: "plain",
    };
  }
  if (known === null) {
    return unknown > 0
      ? { value: "Price unknown", unpricedNote: `${plural(unknown, "miss", "misses")} without a known price`, tone: "muted" }
      : { value: "n/a", unpricedNote: "No turn has a known loss figure", tone: "muted" };
  }
  return unknown > 0
    ? { value: "$0 known", unpricedNote: `+ ${plural(unknown, "unpriced miss", "unpriced misses")}`, tone: "plain" }
    : { value: "$0", unpricedNote: null, tone: "plain" };
}

/**
 * Session cost split into cache read, cache write and uncached input. Each part that is null reads
 * "unknown"; nothing to show (all unknown or all zero) returns null.
 */
export function costBreakdownLabel(
  s: Pick<SessionSummary, "cacheReadCostUsd" | "cacheWriteCostUsd" | "uncachedInputCostUsd" | "unpricedTurnCount">
): string | null {
  const parts = [s.cacheReadCostUsd, s.cacheWriteCostUsd, s.uncachedInputCostUsd];
  if (!parts.some((p) => p !== null && p > 0)) return null;
  const fmt = (n: number | null) => (n === null ? "unknown" : formatUsd(n));
  const scope = s.unpricedTurnCount > 0 ? " · priced turns only" : "";
  return `Read ${fmt(s.cacheReadCostUsd)} · Write ${fmt(s.cacheWriteCostUsd)} · Uncached ${fmt(s.uncachedInputCostUsd)}${scope}`;
}

type Usage = TurnSummary["usage"];

/** Which counters were reported. Rows from before kvdiff 0.2 have no flags and follow usageAvailable. */
export function reportedCounters(u: Usage): UsageCounters {
  if (u.reported) return u.reported;
  const all = u.usageAvailable !== false;
  return { prompt: all, cacheRead: all, cacheWrite: all, output: all };
}

/** "1,200 read · 0 write · 300 uncached", with "unknown" for each counter the provider did not report. */
export function promptCountersLabel(u: Usage): string {
  const r = reportedCounters(u);
  const fmt = (ok: boolean, n: number) => (ok ? formatTokens(n) : "unknown");
  return `${fmt(r.cacheRead, u.cacheReadTokens)} read · ${fmt(r.cacheWrite, u.cacheWriteTokens)} write · ${fmt(r.prompt, u.inputTokens)} uncached`;
}

/**
 * Waterfall bar shares of the prompt. When any prompt counter was not reported the split is
 * unknown (known: false) and no segment is drawn from a stand-in zero.
 */
export function usageBar(u: Usage): { known: boolean; read: number; write: number; uncached: number } {
  const r = reportedCounters(u);
  if (!r.prompt || !r.cacheRead || !r.cacheWrite || u.totalPromptTokens <= 0) {
    return { known: false, read: 0, write: 0, uncached: 0 };
  }
  const total = u.totalPromptTokens;
  return { known: true, read: u.cacheReadTokens / total, write: u.cacheWriteTokens / total, uncached: u.inputTokens / total };
}

/** Whether the counters needed to measure this turn's cache were reported. */
function cacheMeasured(t: TurnSummary): boolean {
  if (t.diagnosis.kind === "USAGE_UNAVAILABLE") return false;
  const r = reportedCounters(t.usage);
  return r.prompt && r.cacheRead && r.cacheWrite;
}

/** Inspector loss figure: dollars, re-read tokens, "none" for a measured zero, else "unknown". */
export function turnLossLabel(t: TurnSummary): string {
  const figure = lossFigure(t);
  return isIncompleteTurn(t) && figure !== "none" && figure !== "unknown" ? `~${figure} · partial` : figure;
}

function lossFigure(t: TurnSummary): string {
  const d = t.diagnosis;
  if (d.wastedUsd !== null && d.wastedUsd > 0) return formatUsd(d.wastedUsd);
  const tokens = d.wastedTokens ?? 0;
  if (tokens > 0) {
    const price = d.wastedUsd === null && t.costStatus !== "local" ? " · price unknown" : "";
    const time = typeof d.wastedMs === "number" && d.wastedMs > 0 ? ` · ${formatSeconds(d.wastedMs)}` : "";
    return `${formatTokens(tokens)} tok${price}${time}`;
  }
  if (d.wastedUsd === 0 || cacheMeasured(t)) return "none";
  return "unknown";
}

type SnippetSplit = ReturnType<typeof highlightSnippetAt>;

/**
 * The inspector's before/after split. Each side gets its own offset and the other side's, so
 * windows that do not start at the same byte still line up. The shorter side of an insertion has
 * an empty `changed` part: nothing was removed there.
 */
export function snippetDiffs(
  d: Pick<TurnSummary["diagnosis"], "prevSnippet" | "currSnippet" | "prevHighlightOffset" | "currHighlightOffset">
): { prev: SnippetSplit; curr: SnippetSplit } {
  return {
    prev: highlightSnippetAt(d.prevSnippet, d.currSnippet, d.prevHighlightOffset, d.currHighlightOffset),
    curr: highlightSnippetAt(d.currSnippet, d.prevSnippet, d.currHighlightOffset, d.prevHighlightOffset),
  };
}
