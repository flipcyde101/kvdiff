/**
 * Measurement wording shared by every presentation surface: the local UI (ui/src/labels.ts) and
 * the share reports (src/report/share.ts). One formatter per figure, so a missing measurement can
 * never read as "$0" on one surface and "Price unknown" on another.
 */
import type { CostUncertaintyReason, GenerationStatus, SessionSummary } from "../types.js";

export function formatUsd(n: number): string {
  return `$${n.toFixed(n >= 1 ? 2 : 4)}`;
}

export function formatTokens(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Plain words for the assumptions a known cost rests on (see CostUncertaintyReason). */
export const COST_UNCERTAIN_LABEL: Record<CostUncertaintyReason, string> = {
  CACHE_WRITE_SPLIT_INFERRED: "cache-write 5m/1h split inferred",
  CACHE_WRITE_SPLIT_BELOW_TOTAL: "cache-write buckets below the reported total",
  CACHE_WRITE_SPLIT_ABOVE_TOTAL: "cache-write buckets above the reported total",
  CONTEXT_TIER_INDETERMINATE: "prompt-length price tier uncertain",
  CACHE_WRITE_UNREPORTED: "cache-write premium not reported",
};

/** "approximate: a · b" for a cost that rests on assumptions; null when it rests on none. */
export function costUncertainNote(reasons: readonly CostUncertaintyReason[] | undefined): string | null {
  const list = [...new Set(reasons ?? [])];
  if (list.length === 0) return null;
  return `approximate: ${list.map((r) => COST_UNCERTAIN_LABEL[r] ?? r).join(" · ")}`;
}

/** Short name of an incomplete generation; null for a complete one (and rows without a status). */
export function generationStatusText(status: GenerationStatus | undefined): string | null {
  if (status === "provider_error") return "Provider error";
  if (status === "unterminated") return "Stream cut off";
  return null;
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
