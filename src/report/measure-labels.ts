/**
 * Measurement wording shared by every presentation surface: the local UI (ui/src/labels.ts) and
 * the share reports (src/report/share.ts). One formatter per figure, so a missing measurement can
 * never read as "$0" on one surface and "Price unknown" on another.
 */
import type {
  CacheDiagnosis,
  CompactionEvidenceGap,
  CompactionFacts,
  CostUncertaintyReason,
  GenerationStatus,
  SessionSummary,
  TokenUsage,
  UsageConflict,
} from "../types.js";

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

/**
 * Short name of an incomplete generation; null for a complete one (and rows without a status).
 * B04: "unterminated" means no completion evidence arrived: a stream cut off, but also a delivered
 * background acknowledgement (queued, in_progress) or a body with no terminal state. The cause is
 * not recorded, so the name is cause-neutral.
 */
export function generationStatusText(status: GenerationStatus | undefined): string | null {
  if (status === "provider_error") return "Provider error";
  if (status === "unterminated") return "Generation unfinished";
  return null;
}

/** Prefix of a turn's heal note when --heal left its request alone (src/heal/canonicalize.ts). */
export const HEAL_SKIPPED_NOTE_PREFIX = "heal skipped: ";

/** A turn's heal notes split into changes --heal made and reasons it left the request alone (H8). */
export function splitHealNotes(changes: readonly string[]): { applied: string[]; skipped: string[] } {
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const c of changes) {
    if (c.startsWith(HEAL_SKIPPED_NOTE_PREFIX)) skipped.push(c.slice(HEAL_SKIPPED_NOTE_PREFIX.length));
    else applied.push(c);
  }
  return { applied, skipped };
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

/** Next to a break's location when its baseline is not a proven ancestor (diagnosis.baselineInferred). */
export const BASELINE_INFERRED_LABEL = "Comparison turn inferred, not proven";

/** Short names for the evidence a possible compaction lacks (see CompactionEvidenceGap). */
export const EVIDENCE_GAP_LABEL: Record<CompactionEvidenceGap, string> = {
  no_summary_marker: "no compaction summary marker",
  small_history: "history too short",
  few_replaced: "too few messages replaced",
  too_many_new_items: "too many new messages after it",
  context_changed: "tools or system prompt changed too",
  baseline_not_proven: "baseline not the proven predecessor",
  prefix_not_served: "kept prefix not served from cache",
};

/** "a; b" for the known gap codes; "" when none is recorded (or none is known to this build). */
export function evidenceGapsText(gaps: readonly CompactionEvidenceGap[] | undefined): string {
  return [...new Set(gaps ?? [])]
    .map((g) => EVIDENCE_GAP_LABEL[g])
    .filter((x): x is string => typeof x === "string")
    .join("; ");
}

/**
 * The compaction facts of an ordinary turn whose history is shaped like a compaction but whose
 * evidence is partial (confidence "possible", or a pre-0.2 compaction later counted as a miss).
 * Null on a confirmed compaction (kind COMPACTED) and on turns without compaction facts.
 */
export function possibleCompactionFacts(d: Pick<CacheDiagnosis, "kind" | "compaction">): CompactionFacts | null {
  const c = d.compaction;
  if (!c || d.kind === "COMPACTED" || c.confidence === "confirmed") return null;
  return c;
}

/** "12 → 4 messages", or null when the counts are not numbers. */
export function messageCountsText(c: Pick<CompactionFacts, "messagesBefore" | "messagesAfter">): string | null {
  if (!Number.isFinite(c.messagesBefore) || !Number.isFinite(c.messagesAfter)) return null;
  return `${formatTokens(c.messagesBefore)} → ${formatTokens(c.messagesAfter)} messages`;
}

/** Plain names for provider counters that contradict each other (see UsageConflict). */
export const USAGE_CONFLICT_LABEL: Record<UsageConflict["code"], string> = {
  CACHE_WRITE_ABOVE_PROMPT: "cache-write count above the prompt left after cache reads",
  TOTAL_TOKENS_UNEXPLAINED: "total tokens not explained by the reported categories",
};

/**
 * One line per counter conflict: "<what>: 1,200 reported, 500 used". Only numbers and fixed words,
 * so it is safe in a redacted share. A code this build does not know reads "counters disagree".
 */
export function usageConflictLines(u: Pick<TokenUsage, "conflicts">): string[] {
  if (!Array.isArray(u.conflicts)) return [];
  return u.conflicts.map((c) => {
    const what = USAGE_CONFLICT_LABEL[c?.code] ?? "counters disagree";
    const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? formatTokens(n) : "unknown");
    return `${what}: ${num(c?.reported)} reported, ${num(c?.used)} used`;
  });
}
