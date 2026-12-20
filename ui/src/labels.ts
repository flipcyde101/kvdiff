import type { TurnSummary } from "./api.js";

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
  USAGE_UNAVAILABLE: "No usage reported",
  UNKNOWN: "Unexplained miss",
};

export function isBreakTurn(t: TurnSummary): boolean {
  const k = t.diagnosis.kind;
  return k !== "NONE" && k !== "FIRST_TURN" && k !== "USAGE_UNAVAILABLE";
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

/** Cost cell: wasted dollars for paid APIs, re-read tokens and time for local servers, else latency. */
export function costLabel(t: TurnSummary): string {
  const d = t.diagnosis;
  if (d.wastedUsd !== null && d.wastedUsd > 0) return `${formatUsd(d.wastedUsd)} lost`;
  const tokens = d.wastedTokens ?? 0;
  if (tokens > 0) {
    const time = typeof d.wastedMs === "number" && d.wastedMs > 0 ? ` · ${formatSeconds(d.wastedMs)}` : "";
    return `${formatTokens(tokens)} tok${time}`;
  }
  return `${t.latencyMs} ms`;
}
