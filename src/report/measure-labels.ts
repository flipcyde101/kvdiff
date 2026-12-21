/**
 * Measurement wording shared by every presentation surface: the local UI (ui/src/labels.ts) and
 * the share reports (src/report/share.ts). One formatter per figure, so a missing measurement can
 * never read as "$0" on one surface and "Price unknown" on another.
 */
import type {
  CacheDiagnosis,
  CompactionCandidateRejection,
  CompactionEvidenceGap,
  CompactionFacts,
  CostUncertaintyReason,
  GenerationStatus,
  SessionSummary,
  TokenUsage,
  TurnSummary,
  UsageConflict,
} from "../types.js";

export function formatUsd(n: number): string {
  return `$${n.toFixed(n >= 1 ? 2 : 4)}`;
}

/**
 * `n` at `places` decimals, rounded up (8A06): a figure shown after "at most" must not fall below
 * the bound it stands for. toFixed rounds to the nearest; one rounded down is raised by one unit.
 */
export function ceilFixed(n: number, places: number): string {
  const unit = 10 ** -places;
  const nearest = Number(n.toFixed(places));
  return (nearest < n - unit * 1e-6 ? nearest + unit : nearest).toFixed(places);
}

/** `n` at `places` decimals, rounded down: a figure shown after "at least" must not exceed it. */
export function floorFixed(n: number, places: number): string {
  const unit = 10 ** -places;
  const nearest = Number(n.toFixed(places));
  return (nearest > n + unit * 1e-6 ? nearest - unit : nearest).toFixed(places);
}

/** formatUsd for a figure that bounds a value from below: rounded down at the shown precision. */
export function formatUsdLowerBound(n: number): string {
  return `$${floorFixed(n, n >= 1 ? 2 : 4)}`;
}

/** In front of a loss that is a minimum (see lossIsLowerBound). */
export const LOWER_BOUND_PREFIX = "at least ";

/**
 * Whether a turn's loss (wastedTokens, wastedUsd) is a minimum: the counts prove part of a
 * compaction's kept prefix was missed (compaction.keptShortfallTokens), and only that proven part
 * is counted. Read structurally: rows and builds without the field are not minimums.
 */
export function lossIsLowerBound(d: { compaction?: object }): boolean {
  const c = d.compaction;
  return c !== undefined && "keptShortfallTokens" in c && typeof c.keptShortfallTokens === "number";
}

/** formatUsd for a figure that bounds a value from above: rounded up at the shown precision. */
export function formatUsdUpperBound(n: number): string {
  return `$${ceilFixed(n, n >= 1 ? 2 : 4)}`;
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
 * Said beside a known loss when it is not the session's total (N17): `totalWastedUsd` is null, so
 * some turn's loss is unknown (a failed or unmeasured generation, an unpriced miss). Used as is only
 * for a summary without wasteUnknownTurnCount (built before it existed); otherwise the turns are
 * counted (see otherUnknownLossNote).
 */
export const PARTIAL_LOSS_NOTE = "+ turns unmeasured or unpriced";

type LossCounts = Pick<SessionSummary, "knownWastedUsd" | "totalWastedUsd" | "unpricedWasteTurnCount" | "wasteUnknownTurnCount">;

/**
 * "+ 2 turns unmeasured or unpriced" for the turns whose loss is unknown besides the unpriced misses
 * (wasteUnknownTurnCount less unpricedWasteTurnCount); PARTIAL_LOSS_NOTE when the known sum is
 * partial, no miss is unpriced and the summary has no count; null when nothing else is missing.
 */
export function otherUnknownLossNote(s: LossCounts): string | null {
  const counted = typeof s.wasteUnknownTurnCount === "number";
  const others = counted ? Math.max(0, (s.wasteUnknownTurnCount ?? 0) - s.unpricedWasteTurnCount) : 0;
  if (others > 0) return `+ ${plural(others, "turn")} unmeasured or unpriced`;
  // A partial sum that no count explains (an older summary): named without a number.
  const partial = s.knownWastedUsd !== null && s.totalWastedUsd === null;
  return partial && s.unpricedWasteTurnCount === 0 ? PARTIAL_LOSS_NOTE : null;
}

/**
 * Lost to misses: known dollars (plus unpriced misses), re-read tokens when no dollar figure exists,
 * "Price unknown" when misses have no figure at all, and "n/a" when no turn has a loss figure.
 * "$0" only for a measured zero. N17: a known sum is the total only when `totalWastedUsd` is not
 * null; otherwise it reads "known" with a note, also when no miss is counted as unpriced.
 */
export function sessionWastedLabel(
  s: LossCounts & Pick<SessionSummary, "totalWastedTokens">
): { value: string; unpricedNote: string | null; tone: "muted" | "plain" } {
  const unknown = s.unpricedWasteTurnCount;
  const known = s.knownWastedUsd;
  // The turns whose loss is unknown besides the unpriced misses (or the partial note without a count).
  const others = otherUnknownLossNote(s);
  const missing =
    [unknown > 0 ? `+ ${plural(unknown, "unpriced miss", "unpriced misses")}` : null, others].filter((x) => x !== null).join(" ") || null;
  if (known !== null && known > 0) {
    return missing !== null
      ? { value: `${formatUsd(known)} known`, unpricedNote: missing, tone: "plain" }
      : { value: formatUsd(known), unpricedNote: null, tone: "plain" };
  }
  // R11 / 8A04: the turns unknown for another reason are kept beside the unpriced misses.
  const withOthers = (note: string): string => (others !== null ? `${note} ${others}` : note);
  if ((s.totalWastedTokens ?? 0) > 0) {
    return {
      value: `${formatTokens(s.totalWastedTokens)} tok`,
      unpricedNote: unknown > 0 ? withOthers(`price unknown for ${plural(unknown, "miss", "misses")}`) : others,
      tone: "plain",
    };
  }
  if (known === null) {
    return unknown > 0
      ? { value: "Price unknown", unpricedNote: withOthers(`${plural(unknown, "miss", "misses")} without a known price`), tone: "muted" }
      : {
          value: "n/a",
          unpricedNote: others !== null ? `No turn has a known loss figure (${others})` : "No turn has a known loss figure",
          tone: "muted",
        };
  }
  return missing !== null ? { value: "$0 known", unpricedNote: missing, tone: "plain" } : { value: "$0", unpricedNote: null, tone: "plain" };
}

/**
 * The masthead's "$0.5000 re-paid on misses"; "$0.5000 known re-paid on misses" when that sum is
 * not the session's total (N17). Null when no dollars are known to have been re-paid.
 */
export function sessionRepaidText(s: Pick<SessionSummary, "knownWastedUsd" | "totalWastedUsd">): string | null {
  if (s.knownWastedUsd === null || s.knownWastedUsd <= 0) return null;
  return `${formatUsd(s.knownWastedUsd)}${s.totalWastedUsd === null ? " known" : ""} re-paid on misses`;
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

/**
 * Whether a possible-compaction note still shows an agent's own compaction: every structural check
 * passed, so all that is missing is the link to the turn it compacted (baseline_not_proven) or the
 * cache service of the kept part (prefix_not_served, or no gap at all where that service is only
 * unproven). False when a structural check failed, and when the gaps were not recorded: an absent
 * list proves nothing.
 */
export function compactionStructureShown(c: Pick<CompactionFacts, "evidenceGaps">): boolean {
  return Array.isArray(c.evidenceGaps) && c.evidenceGaps.every((g) => g === "baseline_not_proven" || g === "prefix_not_served");
}

const MAX_TURNS_NAMED = 8;

/** "turn 5", "turns 5, 9", and past MAX_TURNS_NAMED numbers "turns 1, 2, ... and 14 more". */
export function turnList(indexes: readonly number[]): string {
  const rest = indexes.length - MAX_TURNS_NAMED;
  return (
    `${indexes.length === 1 ? "turn" : "turns"} ${indexes.slice(0, MAX_TURNS_NAMED).join(", ")}` + (rest > 0 ? ` and ${rest} more` : "")
  );
}

/** The turns that carry a possible-compaction note, whatever their own kind (see possibleCompactionFacts). */
export function possibleCompactionTurnIndexes(turns: readonly Pick<TurnSummary, "turnIndex" | "diagnosis">[]): number[] {
  return turns.filter((t) => possibleCompactionFacts(t.diagnosis) !== null).map((t) => t.turnIndex);
}

/** What a possible compaction is not: the session's compaction count and re-cache leave it out. */
export const POSSIBLE_COMPACTION_NOTE = "not confirmed, so not counted as an expected re-cache";

/** "turns 5, 9 (not confirmed, so not counted as an expected re-cache)": turn numbers and fixed words only. */
export function possibleCompactionsText(indexes: readonly number[]): string {
  return `${turnList(indexes)} (${POSSIBLE_COMPACTION_NOTE})`;
}

/** The few words a text report gives for why a compaction candidate was not used. */
export function compactionRejectedShortText(r: CompactionCandidateRejection): string {
  const reason =
    r.reason === "opener_sent_before"
      ? "an earlier turn starts with its first message"
      : r.reason === "not_compaction"
        ? "not structured like a compaction"
        : r.reason === "not_judged"
          ? "not judged"
          : evidenceGapsText(r.evidenceGaps) || "evidence incomplete";
  // 8A05: only a judged answer rules a compaction out; the others leave it open.
  return rejectionIsJudged(r)
    ? `not a compaction of turn ${r.candidateTurnIndex}: ${reason}`
    : `checked as a compaction of turn ${r.candidateTurnIndex}, not used: ${reason}`;
}

/**
 * Whether a rejection is a judged answer that the request is not a compaction of that turn
 * (opener_sent_before, not_compaction). not_judged and evidence_incomplete leave it open.
 */
function rejectionIsJudged(r: Pick<CompactionCandidateRejection, "reason">): boolean {
  return r.reason === "opener_sent_before" || r.reason === "not_compaction";
}

/**
 * The note for a turn the store checked as a compaction of an earlier turn and did not compare with
 * it (see CompactionCandidateRejection); null when there is none. Fixed words and turn numbers only.
 */
export function compactionRejectedNote(
  d: Pick<CacheDiagnosis, "compactionCandidateRejected">
): { title: string; detail: string } | null {
  const r = d.compactionCandidateRejected;
  if (!r) return null;
  const n = `turn #${r.candidateTurnIndex}`;
  const why =
    r.reason === "opener_sent_before"
      ? "an earlier turn starts with this request's first message, so it continues that conversation."
      : r.reason === "not_compaction"
        ? `compared with ${n}, the request is not structured like a compaction.`
        : r.reason === "not_judged"
          ? "it was recorded without a diagnosis that could judge it."
          : `the request is shaped like a compaction of it, but the evidence is missing` +
            `${evidenceGapsText(r.evidenceGaps) ? ` (${evidenceGapsText(r.evidenceGaps)})` : ""}.`;
  return {
    title: rejectionIsJudged(r) ? `Not a compaction of ${n}` : "Compaction candidate not used",
    detail: `kvdiff checked whether this request compacts ${n} and did not compare it with that turn: ${why}`,
  };
}

/** In front of a re-cache figure that bounds a compaction's own share from above. */
export const UPPER_BOUND_PREFIX = "at most ";

/**
 * Whether a compaction's re-cache figures (rewrittenTokens, recacheUsd) are an upper bound of its
 * own share: new items follow the summary and the provider reports one uncached count for all of
 * them (attribution "upper_bound"). The diagnosis then says "at most", and so must every figure
 * shown beside it.
 */
export function recacheIsUpperBound(c: Pick<CompactionFacts, "attribution"> | undefined): boolean {
  // Compared as a string: a stored row can carry a value the type of the build reading it does not list.
  const attribution: string | undefined = c?.attribution;
  return attribution === "upper_bound";
}

/**
 * Whether a session's re-cache totals (compactionRecacheUsd, compactionRecacheTokens) are upper
 * bounds: at least one of its compactions reports one (compactionRecacheUpperBoundCount). False for
 * a summary without that count.
 */
export function sessionRecacheIsUpperBound(s: object): boolean {
  if (!("compactionRecacheUpperBoundCount" in s)) return false;
  const count: unknown = s.compactionRecacheUpperBoundCount;
  return typeof count === "number" && count > 0;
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
