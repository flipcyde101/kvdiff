import type { CacheDiagnosis, TurnSummary } from "../types.js";
import {
  messageCountsText,
  POSSIBLE_COMPACTION_NOTE,
  possibleCompactionFacts,
  possibleCompactionTurnIndexes,
  recacheIsUpperBound,
  splitHealNotes,
  turnList,
  UPPER_BOUND_PREFIX,
  LOWER_BOUND_PREFIX,
  ceilFixed,
  floorFixed,
  lossIsLowerBound,
} from "../report/measure-labels.js";
import { effectivePromptTokens } from "../usage.js";

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function fmtSec(ms: number): string {
  return ms >= 10_000 ? `${(ms / 1000).toFixed(0)} s` : `${(ms / 1000).toFixed(1)} s`;
}

/** A miss with something to fix. A context compaction is expected, so it is reported apart from breaks. */
function isBreak(d: CacheDiagnosis): boolean {
  return d.kind !== "NONE" && d.kind !== "FIRST_TURN" && d.kind !== "USAGE_UNAVAILABLE" && d.kind !== "COMPACTED";
}

/** Only a generation the provider completed is a measurement (same rule as the session summary). */
function isComplete(turn: TurnSummary): boolean {
  return (turn.generationStatus ?? "complete") === "complete";
}

/**
 * "COMPACTED: 20 → 2 messages, 18,000 tok still cached, one-time re-cache 6,500 tok ($0.0222)";
 * "at most 6,500 tok" when the figures bound the compaction's own share (see recacheIsUpperBound).
 */
function formatCompaction(d: CacheDiagnosis): string {
  const c = d.compaction;
  if (!c) return "COMPACTED (expected one-time re-cache)";
  const bound = recacheIsUpperBound(c) ? UPPER_BOUND_PREFIX : "";
  // 8A06: a bound is rounded up, so the figure shown still bounds the share.
  const cost = c.recacheUsd === null ? "price unknown" : `$${bound ? ceilFixed(c.recacheUsd, 4) : c.recacheUsd.toFixed(4)}`;
  return (
    `COMPACTED: ${fmtInt(c.messagesBefore)} → ${fmtInt(c.messagesAfter)} messages, ${fmtInt(c.keptPrefixTokens)} tok still cached, ` +
    `one-time re-cache ${bound}${fmtInt(c.rewrittenTokens)} tok (${cost}), expected`
  );
}

/**
 * "possible compaction (20 → 2 messages, not confirmed)" for a turn that carries the note, else "".
 * The note sits on a turn of another kind (a hit, a first turn, a counted miss), so without this
 * part a run that compacted shows nothing that says so.
 */
function formatPossibleCompaction(d: CacheDiagnosis): string {
  const c = possibleCompactionFacts(d);
  if (!c) return "";
  const counts = messageCountsText(c);
  return `possible compaction (${counts ? `${counts}, ` : ""}not confirmed)`;
}

/** "re-read 1,583 tok (51 s)" for turns that re-read cached tokens, or "" when nothing was lost. */
export function formatReread(d: CacheDiagnosis): string {
  const tokens = d.wastedTokens ?? 0;
  if (tokens <= 0) return "";
  const time = typeof d.wastedMs === "number" && d.wastedMs > 0 ? ` (${fmtSec(d.wastedMs)})` : "";
  return `re-read ${lossIsLowerBound(d) ? LOWER_BOUND_PREFIX : ""}${fmtInt(tokens)} tok${time}`;
}

/**
 * "at $.messages[2] (byte 120)", or why the location is unavailable. N29: "" when the break has
 * no location at all (an expired cache, an evicted slot, a model change: nothing diverged at a
 * byte), never the placeholders "$" and "byte 0"; half a location prints the half that exists.
 */
function formatLocation(d: CacheDiagnosis): string {
  if (d.locationUnavailable) return `location unavailable (${d.locationUnavailable})`;
  if (d.jsonPath === null) return d.byteOffset === null ? "" : `at byte ${d.byteOffset}`;
  return d.byteOffset === null ? `at ${d.jsonPath}` : `at ${d.jsonPath} (byte ${d.byteOffset})`;
}

/**
 * Why a request the heal flags were to change went out as sent, or "". The reason names schema
 * keys and indexes only (see the heal tables), so it can be printed.
 */
function notHealedReason(turn: TurnSummary): string {
  return turn.healed ? "" : (splitHealNotes(turn.healChanges).skipped[0] ?? "");
}

/** "not healed (messages[1].role has an unsupported value)", or "". */
function formatNotHealed(turn: TurnSummary): string {
  const reason = notHealedReason(turn);
  return reason ? `not healed (${reason})` : "";
}

/**
 * "Heal: 3 of 17 requests changed; 4 forwarded as sent, not healed (3: <reason>; 1: other reasons)",
 * or "" when healing changed nothing and left nothing out (it was off, or had nothing to do).
 * Without this line a run under --heal that could read none of its requests ends like any other.
 */
function formatHeal(turns: TurnSummary[]): string {
  const changed = turns.filter((t) => t.healed).length;
  const reasons = new Map<string, number>();
  for (const t of turns) {
    const reason = notHealedReason(t);
    if (reason) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  const left = [...reasons.values()].reduce((acc, n) => acc + n, 0);
  if (changed === 0 && left === 0) return "";
  let text = `${changed} of ${turns.length} ${turns.length === 1 ? "request" : "requests"} changed`;
  if (left > 0) {
    // The most common reason, the first seen among equals; a Map keeps insertion order.
    const [reason, count] = [...reasons.entries()].reduce((best, entry) => (entry[1] > best[1] ? entry : best));
    const why = count === left ? reason : `${count}: ${reason}; ${left - count}: other reasons`;
    text += `; ${left} forwarded as sent, not healed (${why})`;
  }
  return `[kvdiff] Heal: ${text}`;
}

/** The turn's price rests on an assumption (contradictory or missing counters; see costUncertainReasons). */
function estimated(turn: TurnSummary): boolean {
  return turn.costUsd !== null && (turn.costUncertainReasons?.length ?? 0) > 0;
}

/** One stderr line per recorded turn in serve mode. */
export function formatTurnLine(turn: TurnSummary): string {
  const d = turn.diagnosis;
  const parts = [
    `[kvdiff] Turn #${turn.turnIndex} (${turn.provider}/${turn.model})`,
    d.cacheHitRate === null ? "Hit n/a (usage incomplete)" : `Hit ${Math.round(d.cacheHitRate * 100)}%`,
    turn.costUsd === null
      ? "price unknown"
      : `$${turn.costUsd.toFixed(4)}${turn.costStatus === "local" ? " (local)" : ""}${estimated(turn) ? " (estimated)" : ""}`,
  ];
  // Read from the request, so it holds for an incomplete generation too.
  const possibleCompaction = formatPossibleCompaction(d);
  const notHealed = formatNotHealed(turn);
  if (!isComplete(turn)) {
    // Preliminary counters: shown, but never a measured hit, loss or break.
    parts.push(`generation ${turn.generationStatus} (not measured)`);
    if (possibleCompaction) parts.push(possibleCompaction);
    if (notHealed) parts.push(notHealed);
    return parts.join(" | ");
  }
  if (d.kind === "COMPACTED") {
    // Expected: say what the compaction cost once instead of flagging it as waste.
    return `${parts.join(" | ")} | ${formatCompaction(d)}${notHealed ? ` | ${notHealed}` : ""}`;
  }
  if (d.wastedUsd !== null && d.wastedUsd > 0) {
    // A proven kept-prefix shortfall is a minimum: "at least", rounded down.
    parts.push(lossIsLowerBound(d) ? `wasted ${LOWER_BOUND_PREFIX}-$${floorFixed(d.wastedUsd, 4)}` : `wasted -$${d.wastedUsd.toFixed(4)}`);
  }
  else if (d.wastedUsd === null && (d.wastedTokens ?? 0) > 0) parts.push("wasted price unknown");
  const reread = formatReread(d);
  if (reread) parts.push(reread);
  if (possibleCompaction) parts.push(possibleCompaction);
  if (notHealed) parts.push(notHealed);
  let line = parts.join(" | ");
  if (isBreak(d)) {
    line += ` ⚠ ${d.kind}${d.locationUnavailable ? ` (${formatLocation(d)})` : d.jsonPath ? ` at ${d.jsonPath}` : ""}`;
  }
  if (d.fullReprocess) line += " (whole cache dropped: hybrid model?)";
  return line;
}

export function formatExitSummary(turns: TurnSummary[], uiUrl: string): string {
  const count = turns.length;
  if (count === 0) {
    return [
      "",
      `[kvdiff] Session complete: 0 turns captured.`,
      `[kvdiff] UI: ${uiUrl}`,
    ].join("\n");
  }

  // Same rule as the session summary: warm-ups, unmeasured turns, incomplete generations and
  // zero-token prompts are not part of the hit rate; a zero denominator is n/a, never 0%.
  const measured = turns.filter(isComplete);
  const hitRateTurns = measured.filter(
    (t) => t.diagnosis.kind !== "FIRST_TURN" && t.diagnosis.kind !== "USAGE_UNAVAILABLE" && effectivePromptTokens(t.usage) > 0
  );
  // The billed (effective) prompt size, as the store's weighted rate and the price use.
  const hitPrompt = hitRateTurns.reduce((acc, t) => acc + effectivePromptTokens(t.usage), 0);
  const hitRead = hitRateTurns.reduce((acc, t) => acc + t.usage.cacheReadTokens, 0);
  const hitText = hitPrompt > 0 ? `${Math.round((hitRead / hitPrompt) * 100)}%` : "n/a";
  const pricedTurns = turns.filter((t) => t.costUsd !== null);
  const unpricedTurns = count - pricedTurns.length;
  const knownCost = pricedTurns.reduce((acc, t) => acc + (t.costUsd ?? 0), 0);
  const spendText =
    pricedTurns.length === 0
      ? `price unknown (${unpricedTurns} ${unpricedTurns === 1 ? "turn" : "turns"})`
      : `$${knownCost.toFixed(4)}${unpricedTurns > 0 ? ` known + ${unpricedTurns} unpriced ${unpricedTurns === 1 ? "turn" : "turns"}` : ""}`;
  const estimatedTurns = pricedTurns.filter(estimated).length;
  const estimateText =
    estimatedTurns > 0 ? ` (estimated: ${estimatedTurns} ${estimatedTurns === 1 ? "turn rests" : "turns rest"} on an assumption)` : "";
  // A dollar loss is known only where the store kept a figure; an unmeasured or unpriced turn is
  // never a stand-in $0.
  // A compaction's expected re-cache is reported on its own line, not as a loss.
  const lossTurns = turns.filter((t) => t.diagnosis.kind !== "COMPACTED");
  const wasteKnownTurns = lossTurns.filter((t) => t.diagnosis.wastedUsd !== null);
  const wasteUnknownTurns = lossTurns.length - wasteKnownTurns.length;
  const knownWasted = wasteKnownTurns.reduce((acc, t) => acc + (t.diagnosis.wastedUsd ?? 0), 0);
  const unpricedMisses = measured.filter(
    (t) => t.diagnosis.kind !== "COMPACTED" && t.diagnosis.wastedUsd === null && (t.diagnosis.wastedTokens ?? 0) > 0
  ).length;
  // Any turn whose loss is unknown makes the known figure a partial subtotal (H3), even when none of
  // them is a priced-out miss with a token count (failed or unmeasured generations).
  const otherUnknown = Math.max(0, wasteUnknownTurns - unpricedMisses);
  const wastedText =
    wasteKnownTurns.length === 0
      ? `unknown (${wasteUnknownTurns} ${wasteUnknownTurns === 1 ? "turn" : "turns"} unmeasured or unpriced)`
      : `$${knownWasted.toFixed(2)}` +
        (unpricedMisses > 0 ? ` known + ${unpricedMisses} unpriced ${unpricedMisses === 1 ? "miss" : "misses"}` : "") +
        (otherUnknown > 0
          ? `${unpricedMisses > 0 ? "" : " known"} + ${otherUnknown} ${otherUnknown === 1 ? "turn" : "turns"} unmeasured or unpriced (partial)`
          : "");
  // A loss priced on an assumption (e.g. an unreported write premium) is an estimate, as spend is (N06).
  const estimatedMisses = wasteKnownTurns.filter((t) => (t.diagnosis.wastedUsd ?? 0) > 0 && estimated(t)).length;
  const wastedEstimateText =
    estimatedMisses > 0 ? ` (estimated: ${estimatedMisses} ${estimatedMisses === 1 ? "miss rests" : "misses rest"} on an assumption)` : "";
  const lossMeasured = measured.filter((t) => t.diagnosis.kind !== "COMPACTED");
  const totalRereadTokens = lossMeasured.reduce((acc, t) => acc + (t.diagnosis.wastedTokens ?? 0), 0);
  const totalRereadMs = lossMeasured.reduce((acc, t) => acc + (t.diagnosis.wastedMs ?? 0), 0);
  const breaks = measured.filter((t) => isBreak(t.diagnosis));
  const worst = [...breaks].sort(
    (a, b) =>
      (b.diagnosis.wastedUsd ?? 0) - (a.diagnosis.wastedUsd ?? 0) ||
      (b.diagnosis.wastedTokens ?? 0) - (a.diagnosis.wastedTokens ?? 0)
  )[0];

  const lines = [
    "",
    `[kvdiff] Session complete: ${count} turns | Weighted Cache Hit: ${hitText} | Spend: ${spendText}${estimateText} | Wasted: ${wastedText}${wastedEstimateText}`,
  ];

  if (totalRereadTokens > 0) {
    lines.push(
      `[kvdiff] Re-read after cache breaks: ${fmtInt(totalRereadTokens)} tokens${totalRereadMs > 0 ? ` (${fmtSec(totalRereadMs)} of prompt processing)` : ""}`
    );
  }

  const compactions = measured.filter((t) => t.diagnosis.kind === "COMPACTED");
  if (compactions.length > 0) {
    const tokens = compactions.reduce((acc, t) => acc + (t.diagnosis.compaction?.rewrittenTokens ?? t.diagnosis.wastedTokens ?? 0), 0);
    // One compaction whose figure is an upper bound makes the sum one.
    const bound = compactions.some((t) => recacheIsUpperBound(t.diagnosis.compaction)) ? UPPER_BOUND_PREFIX : "";
    lines.push(
      `[kvdiff] Compactions: ${compactions.length} (expected one-time re-cache of ${bound}${fmtInt(tokens)} tokens; ` +
        `only repeated misses after a compaction need fixing)`
    );
  }

  // Every turn's request counts here, complete or not: the note is read from the request.
  const possibleCompactions = possibleCompactionTurnIndexes(turns);
  if (possibleCompactions.length > 0) {
    lines.push(`[kvdiff] Possible compactions: ${possibleCompactions.length} (${turnList(possibleCompactions)}: ${POSSIBLE_COMPACTION_NOTE})`);
  }

  const heal = formatHeal(turns);
  if (heal) lines.push(heal);

  if (worst) {
    const reread = formatReread(worst.diagnosis);
    const location = formatLocation(worst.diagnosis);
    lines.push(
      `[kvdiff] Worst break: Turn #${worst.turnIndex} (${worst.diagnosis.kind})${location ? ` ${location}` : ""} -> ${worst.diagnosis.wastedUsd === null ? "price unknown" : `-$${worst.diagnosis.wastedUsd.toFixed(2)}`}${reread ? `, ${reread}` : ""}`
    );
  }
  lines.push(`[kvdiff] Inspect waterfall: ${uiUrl}`);
  return lines.join("\n");
}
