import type { SessionSummary, TurnSummary } from "./api.js";
import { highlightSnippetAt } from "../../src/diff/highlight.js";
import type { CompactionFacts, LocationUnavailableReason, UsageCounters } from "../../src/types.js";
import {
  BASELINE_INFERRED_LABEL,
  compactionRejectedNote,
  COST_UNCERTAIN_LABEL,
  costUncertainNote,
  evidenceGapsText,
  formatTokens,
  formatUsd,
  messageCountsText,
  possibleCompactionFacts,
  recacheIsUpperBound,
  sessionRecacheIsUpperBound,
  sessionRepaidText,
  sessionWastedLabel,
  splitHealNotes,
  UPPER_BOUND_PREFIX,
  LOWER_BOUND_PREFIX,
  ceilFixed,
  formatUsdLowerBound,
  formatUsdUpperBound,
  lossIsLowerBound,
  usageConflictLines,
} from "../../src/report/measure-labels.js";

// One formatter per figure, shared with the share reports (src/report/measure-labels.ts).
export {
  BASELINE_INFERRED_LABEL,
  compactionRejectedNote,
  COST_UNCERTAIN_LABEL,
  formatTokens,
  formatUsd,
  possibleCompactionFacts,
  sessionRepaidText,
  sessionWastedLabel,
  splitHealNotes,
};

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
  return diagnosisLabel(t);
}

/** The diagnosis alone (no healing precedence): no reliable baseline, or the kind's name. */
export function diagnosisLabel(t: TurnSummary): string {
  if (t.diagnosis.kind === "FIRST_TURN" && t.diagnosis.baselineUnreliable) return BASELINE_UNRELIABLE_LABEL;
  return KIND_LABEL[t.diagnosis.kind] ?? "Unrecognised miss";
}

export type TurnTagTone = "incomplete" | "healed" | "hot" | "expected" | "plain";

/**
 * A12: the waterfall tags of a turn, each judged on its own: generation status, healing and the
 * diagnosis. A healed turn that was also compacted shows both "Healed" and "Context compacted";
 * a plain cache hit with nothing else to say has no tags.
 */
export function turnTags(t: TurnSummary): Array<{ text: string; tone: TurnTagTone }> {
  const tags: Array<{ text: string; tone: TurnTagTone }> = [];
  const gen = generationLabel(t);
  if (gen) tags.push({ text: gen.text, tone: "incomplete" });
  if (t.healed) tags.push({ text: "Healed", tone: "healed" });
  if (t.diagnosis.kind !== "NONE") {
    tags.push({ text: diagnosisLabel(t), tone: isBreakTurn(t) ? "hot" : isCompactedTurn(t) ? "expected" : "plain" });
  }
  if (possibleCompactionFacts(t.diagnosis)) tags.push({ text: POSSIBLE_COMPACTION_LABEL, tone: "plain" });
  if (usageConflictLines(t.usage).length > 0) tags.push({ text: "Counters disagree", tone: "plain" });
  return tags;
}

export const POSSIBLE_COMPACTION_LABEL = "Possible compaction";

/**
 * A turn whose history is shaped like a compaction but whose evidence is partial; a confirmed
 * compaction (COMPACTED) has no such note. The last sentence is the turn's own accounting: only a
 * turn that counts as a break was counted as a miss. A cache hit, a turn with no comparison and an
 * incomplete generation can carry the same note, and count none.
 */
export function possibleCompactionNote(t: TurnSummary): { title: string; detail: string } | null {
  const c = possibleCompactionFacts(t.diagnosis);
  if (!c) return null;
  const counts = messageCountsText(c);
  const gaps = evidenceGapsText(c.evidenceGaps);
  const accounting = isBreakTurn(t)
    ? "kvdiff counts it as an ordinary miss, not an expected re-cache."
    : "kvdiff does not treat it as an expected re-cache, and counts no miss on this turn.";
  return {
    title: POSSIBLE_COMPACTION_LABEL,
    detail:
      `The history is shaped like a context compaction${counts ? ` (${counts})` : ""}, but the evidence is partial` +
      `${gaps ? `: ${gaps}` : ""}. ${accounting}`,
  };
}

/**
 * The inspector's compaction figures. Not cached is observed (prompt tokens not read from cache:
 * cache writes and plain input together, so more than the usage line's "uncached") and shown
 * once, opposite Still cached. 7A03: the count is not attributed to the summary, because nothing
 * measures the summary's part of it (the request can also carry content appended after the
 * summary). Only an earlier 0.2 development row recorded such a part, as a byte-share estimate,
 * and it is shown marked as one. The one-time cost reads "at most" when it bounds the compaction's
 * own share (new items follow the summary; see recacheIsUpperBound). A possible compaction has no
 * one-time cost: its miss is counted as usual. Rows from before kvdiff 0.2.0 have no
 * uncachedTokens and keep the single Rewritten figure.
 */
export function compactionFigures(c: CompactionFacts): Array<{ label: string; value: string }> {
  const tok = (n: number) => `${formatTokens(n)} tok`;
  const est = (n: number) => `~${formatTokens(n)} tok (est.)`;
  const confirmed = c.confidence !== "possible" && c.expected !== false;
  const figs = [
    { label: "Messages", value: `${formatTokens(c.messagesBefore)} → ${formatTokens(c.messagesAfter)}` },
    {
      label: "Replaced",
      value: `${formatTokens(c.replacedMessages)}${c.keptMessages > 0 ? ` · ${formatTokens(c.keptMessages)} kept` : ""}`,
    },
    { label: "Still cached", value: tok(c.keptPrefixTokens) },
  ];
  if (typeof c.uncachedTokens === "number") {
    figs.push({ label: "Not cached", value: tok(c.uncachedTokens) });
    if (confirmed && c.attribution === "estimated") figs.push({ label: "Summary re-cache", value: est(c.rewrittenTokens) });
  } else {
    figs.push({ label: "Rewritten", value: tok(c.rewrittenTokens) });
  }
  if (confirmed) {
    const bound = recacheIsUpperBound(c) ? UPPER_BOUND_PREFIX : "";
    // 8A06: a bound is rounded up, so the figure shown still bounds the share.
    const usd = c.recacheUsd === null ? null : bound ? ceilFixed(c.recacheUsd, 4) : c.recacheUsd.toFixed(4);
    figs.push({ label: "One-time cost", value: usd === null ? "Price unknown" : `${bound}$${usd}` });
  }
  return figs;
}

/**
 * Provider counters that contradict each other: the turn is unmeasured (no exact price or hit
 * rate). Lists each reported and used value; null when the usage has no conflicts.
 */
export function usageConflictNote(u: TurnSummary["usage"]): { title: string; detail: string; rows: string[] } | null {
  const rows = usageConflictLines(u);
  if (rows.length === 0) return null;
  return {
    title: "Provider counters disagree",
    detail:
      "The provider's usage counters contradict each other, so this turn is unmeasured: kvdiff states no exact price or cache hit rate for it. Reported values:",
    rows,
  };
}

/**
 * Where the before excerpt came from. Excerpts an older build saved without recording their
 * baseline (excerptProvenance "unverified") are not given a guessed turn number.
 */
export function snippetSourceLabel(t: Pick<TurnSummary, "turnIndex" | "diagnosis">): string {
  const d = t.diagnosis;
  if (typeof d.prevTurnIndex === "number") return `Turn ${d.prevTurnIndex}`;
  if (d.excerptProvenance === "unverified") return "Earlier turn (source not recorded)";
  return `Turn ${t.turnIndex - 1}`;
}

/**
 * A13: the inspector's cache-hit figure. An unreliable baseline was never compared, so it gets
 * its own "not compared" text before warm-up formatting; a real warm-up reads "warm-up"; an
 * incomplete generation's rate is marked partial.
 */
export function inspectorHitText(t: TurnSummary): string {
  const d = t.diagnosis;
  if (d.kind === "FIRST_TURN") {
    if (d.baselineUnreliable) return "not compared";
    return d.cacheHitRate === null ? "n/a" : "warm-up";
  }
  const cell = hitLabel(t);
  return generationLabel(t) && cell.text !== "n/a" ? `${cell.text} · partial` : cell.text;
}

/**
 * A11: what the inspector may show about where the prompt changed. When the location is
 * unavailable, or the comparison turn is unreliable, no stored offset, path or excerpt is shown,
 * even if a record carries stray coordinates: the same precedence the share reports apply.
 */
export function inspectorLocation(d: TurnSummary["diagnosis"]): {
  note: { title: string; detail: string } | null;
  jsonPath: string;
  byteOffset: string;
  showCoordinates: boolean;
  showSnippets: boolean;
  /** BASELINE_INFERRED_LABEL when the comparison turn is not a proven ancestor; else null. */
  inferred: string | null;
} {
  const inferred = d.baselineInferred ? BASELINE_INFERRED_LABEL : null;
  const note = d.locationUnavailable
    ? locationUnavailableNote(d.locationUnavailable)
    : d.baselineUnreliable
      ? {
          title: BASELINE_UNRELIABLE_LABEL,
          detail:
            "Earlier requests look like this one, but none is proven to be the turn it continues, so kvdiff did not compare bytes or treat this as a cache warm-up." +
            (d.baselineSearchTruncated
              ? " The comparison search stopped early: more earlier requests share this opening than kvdiff reads, and the parent may be among those left unread."
              : ""),
        }
      : null;
  if (note) return { note, jsonPath: "not comparable", byteOffset: "not comparable", showCoordinates: false, showSnippets: false, inferred };
  return {
    note: null,
    inferred,
    jsonPath: d.jsonPath ?? "n/a",
    byteOffset: d.byteOffset !== null ? d.byteOffset.toLocaleString("en-US") : "n/a",
    showCoordinates: d.byteOffset !== null,
    showSnippets: d.byteOffset !== null && Boolean(d.prevSnippet || d.currSnippet),
  };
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

/**
 * A miss with something to fix: what the session's breakCount counts (N12). A context compaction
 * is an expected one-time re-cache, and an incomplete generation's counters can be partial, so
 * neither is a break.
 */
export function isBreakTurn(t: TurnSummary): boolean {
  const k = t.diagnosis.kind;
  if (isIncompleteTurn(t)) return false;
  return k !== "NONE" && k !== "FIRST_TURN" && k !== "USAGE_UNAVAILABLE" && k !== "COMPACTED";
}

/** Whether the inspector highlights the loss figure: a measured loss of a complete, uncompacted turn. */
export function lossIsHot(t: TurnSummary): boolean {
  const d = t.diagnosis;
  if (d.kind === "COMPACTED" || isIncompleteTurn(t)) return false;
  return (d.wastedUsd !== null && d.wastedUsd > 0) || (d.wastedTokens ?? 0) > 0;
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
        text: "Generation unfinished",
        detail:
          "No completion evidence arrived: the stream may have been cut off, or the provider only acknowledged queued or in-progress work. Its usage counters can be partial, so the hit rate and cost below are not a complete measurement, and kvdiff never compares later turns against it.",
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

/** The cost cell's short form of "at most" (the row is one line; see UPPER_BOUND_PREFIX). */
const CELL_UPPER_BOUND = "≤ ";
/** The cost cell's short form of "at least" (see LOWER_BOUND_PREFIX). */
const CELL_LOWER_BOUND = "≥ ";

/**
 * Cost cell: wasted dollars when the price is known, else re-read tokens and time, else latency.
 * Figures from an incomplete generation are marked approximate with "~", and a compaction's
 * re-cache that bounds its own share with "≤" (see recacheIsUpperBound).
 */
export function costLabel(t: TurnSummary): string {
  const figure = costFigure(t);
  return figure !== null && isIncompleteTurn(t) ? `~${figure}` : figure ?? `${t.latencyMs} ms`;
}

/** The cost cell in words, for the turn's accessible name: "about" for "~", "at most" for "≤". */
export function costLabelSpoken(t: TurnSummary): string {
  return costLabel(t).replace("~", "about ").replace(CELL_UPPER_BOUND, UPPER_BOUND_PREFIX).replace(CELL_LOWER_BOUND, LOWER_BOUND_PREFIX);
}

function costFigure(t: TurnSummary): string | null {
  const d = t.diagnosis;
  if (d.kind === "COMPACTED") {
    const bound = recacheIsUpperBound(d.compaction) ? CELL_UPPER_BOUND : "";
    if (d.wastedUsd !== null && d.wastedUsd > 0) return `${bound}${bound ? formatUsdUpperBound(d.wastedUsd) : formatUsd(d.wastedUsd)} re-cache`;
    const rewritten = d.compaction?.rewrittenTokens ?? d.wastedTokens ?? 0;
    if (rewritten > 0) return `${bound}${formatTokens(rewritten)} tok re-cache`;
  }
  // A proven kept-prefix shortfall is a minimum: "≥", rounded down.
  const atLeast = lossIsLowerBound(d) ? CELL_LOWER_BOUND : "";
  if (d.wastedUsd !== null && d.wastedUsd > 0) return `${atLeast}${atLeast ? formatUsdLowerBound(d.wastedUsd) : formatUsd(d.wastedUsd)} lost`;
  const tokens = d.wastedTokens ?? 0;
  if (tokens > 0) {
    const time = typeof d.wastedMs === "number" && d.wastedMs > 0 ? ` · ${formatSeconds(d.wastedMs)}` : "";
    return `${atLeast}${formatTokens(tokens)} tok${time}`;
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
  const uncertain = costUncertainNote(t.costUncertainReasons);
  if (uncertain) notes.push(uncertain);
  if (isIncompleteTurn(t)) notes.push("partial usage, generation incomplete");
  const approx = uncertain ? "~" : "";
  return { text: `${approx}$${t.costUsd.toFixed(4)}`, note: notes.length > 0 ? notes.join("; ") : null };
}

/**
 * The compactions' one-time re-cache, shown apart from the loss to misses: dollars, tokens for a
 * $0 (local) re-cache, "unknown" when a compaction's price is unknown, null without compactions.
 * "at most" when the session's totals are upper bounds (see sessionRecacheIsUpperBound).
 */
export function compactionRecacheLabel(
  s: Pick<SessionSummary, "compactionCount" | "compactionRecacheUsd" | "compactionRecacheTokens">
): string | null {
  if ((s.compactionCount ?? 0) <= 0) return null;
  const usd = s.compactionRecacheUsd;
  const tokens = s.compactionRecacheTokens ?? 0;
  const bound = sessionRecacheIsUpperBound(s) ? UPPER_BOUND_PREFIX : "";
  const figure =
    usd === null || usd === undefined
      ? "unknown"
      : `${bound}${usd > 0 || tokens <= 0 ? formatUsd(usd) : `${formatTokens(tokens)} tok`}`;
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

/**
 * The waterfall's scale: the largest prompt among the turns that have a bar, at least 1. N37: a
 * loop, because Math.max(...list) passes every turn as an argument and a very long session
 * (some 100,000 turns) overflows the call stack.
 */
export function maxPromptTokens(turns: TurnSummary[]): number {
  let max = 1;
  for (const t of turns) {
    if (t.usage.totalPromptTokens > max && usageBar(t.usage).known) max = t.usage.totalPromptTokens;
  }
  return max;
}

/**
 * Inspector loss figure: dollars, re-read tokens, "none" for a measured zero, else "unknown".
 * A possible compaction whose loss was left uncounted is "unknown": see lossFigure.
 */
export function turnLossLabel(t: TurnSummary): string {
  const figure = lossFigure(t);
  return isIncompleteTurn(t) && figure !== "none" && figure !== "unknown" ? `~${figure} · partial` : figure;
}

function lossFigure(t: TurnSummary): string {
  const d = t.diagnosis;
  // A compaction's figure is its one-time re-cache: an upper bound when new items follow the summary.
  const bound = d.kind === "COMPACTED" && recacheIsUpperBound(d.compaction) ? UPPER_BOUND_PREFIX : "";
  // A proven kept-prefix shortfall is a minimum: "at least", rounded down.
  const atLeast = !bound && lossIsLowerBound(d) ? LOWER_BOUND_PREFIX : "";
  const usd = (n: number) => (bound ? formatUsdUpperBound(n) : atLeast ? formatUsdLowerBound(n) : formatUsd(n));
  if (d.wastedUsd !== null && d.wastedUsd > 0) return `${bound}${atLeast}${usd(d.wastedUsd)}`;
  const tokens = d.wastedTokens ?? 0;
  if (tokens > 0) {
    const price = d.wastedUsd === null && t.costStatus !== "local" ? " · price unknown" : "";
    const time = typeof d.wastedMs === "number" && d.wastedMs > 0 ? ` · ${formatSeconds(d.wastedMs)}` : "";
    return `${bound}${atLeast}${formatTokens(tokens)} tok${price}${time}`;
  }
  // H3: "none" only for a loss that was measured as zero (dollars or re-read tokens recorded as 0).
  // Complete prompt counters alone do not say a loss was measured: an absent figure is unknown.
  if (d.kind === "USAGE_UNAVAILABLE") return "unknown";
  // A possible compaction with no dollar figure: nothing was counted because a loss on the unchanged
  // part could not be measured, so its zero re-read count is not a measurement either.
  if (d.wastedUsd === null && possibleCompactionFacts(d) !== null) return "unknown";
  // R10: neither is the zero re-read count of a turn whose loss is unknown for another reason: an
  // incomplete generation, a turn with no reliable comparison, an unjudged compaction candidate.
  if (d.wastedUsd === null && (isIncompleteTurn(t) || d.baselineUnreliable === true || d.compactionCandidateRejected?.reason === "not_judged")) {
    return "unknown";
  }
  if (d.wastedUsd === 0 || d.wastedTokens === 0) return "none";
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
