import type { SessionSummary, TurnSummary } from "./api.js";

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

/** A miss with something to fix. A context compaction is an expected one-time re-cache, not a break. */
export function isBreakTurn(t: TurnSummary): boolean {
  const k = t.diagnosis.kind;
  return k !== "NONE" && k !== "FIRST_TURN" && k !== "USAGE_UNAVAILABLE" && k !== "COMPACTED";
}

export function isCompactedTurn(t: TurnSummary): boolean {
  return t.diagnosis.kind === "COMPACTED";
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
  return { text: `${Math.round(t.diagnosis.cacheHitRate * 100)}%`, tone: isBreakTurn(t) ? "hot" : "plain" };
}

/** Cost cell: wasted dollars when the price is known, else re-read tokens and time, else latency. */
export function costLabel(t: TurnSummary): string {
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
  return `${t.latencyMs} ms`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

const UNPRICED_REASON: Record<string, string> = {
  unpriced: "no verified rate for this model",
  unmeasured: "usage counters incomplete",
  legacy: "recorded before kvdiff 0.2 without repriceable usage",
};

/** One turn's cost: dollars, a labelled local $0, or "Price unknown" with the reason. Never a fake $0. */
export function turnCostLabel(t: TurnSummary): { text: string; note: string | null } {
  if (t.costUsd === null) {
    return { text: "Price unknown", note: UNPRICED_REASON[t.costStatus ?? "legacy"] ?? null };
  }
  if (t.costStatus === "local") return { text: "$0 · local", note: null };
  return { text: `$${t.costUsd.toFixed(4)}`, note: null };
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

/** Lost to misses: known dollars (plus unpriced misses), or re-read tokens when no dollar figure exists. */
export function sessionWastedLabel(
  s: Pick<SessionSummary, "knownWastedUsd" | "unpricedWasteTurnCount" | "totalWastedTokens">
): { value: string; unpricedNote: string | null } {
  const unknown = s.unpricedWasteTurnCount;
  const known = s.knownWastedUsd ?? 0;
  if (known > 0) {
    return unknown > 0
      ? { value: `${formatUsd(known)} known`, unpricedNote: `+ ${plural(unknown, "unpriced miss", "unpriced misses")}` }
      : { value: formatUsd(known), unpricedNote: null };
  }
  if ((s.totalWastedTokens ?? 0) > 0) {
    return {
      value: `${formatTokens(s.totalWastedTokens)} tok`,
      unpricedNote: unknown > 0 ? `price unknown for ${plural(unknown, "miss", "misses")}` : null,
    };
  }
  return { value: "$0", unpricedNote: null };
}
