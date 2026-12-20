import type { CacheDiagnosis, TurnRecord } from "../types.js";

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function fmtSec(ms: number): string {
  return ms >= 10_000 ? `${(ms / 1000).toFixed(0)} s` : `${(ms / 1000).toFixed(1)} s`;
}

function isBreak(d: CacheDiagnosis): boolean {
  return d.kind !== "NONE" && d.kind !== "FIRST_TURN" && d.kind !== "USAGE_UNAVAILABLE";
}

/** "re-read 1,583 tok (51 s)" for turns that re-read cached tokens, or "" when nothing was lost. */
export function formatReread(d: CacheDiagnosis): string {
  const tokens = d.wastedTokens ?? 0;
  if (tokens <= 0) return "";
  const time = typeof d.wastedMs === "number" && d.wastedMs > 0 ? ` (${fmtSec(d.wastedMs)})` : "";
  return `re-read ${fmtInt(tokens)} tok${time}`;
}

/** One stderr line per recorded turn in serve mode. */
export function formatTurnLine(turn: TurnRecord): string {
  const d = turn.diagnosis;
  const parts = [
    `[kvdiff] Turn #${turn.turnIndex} (${turn.provider}/${turn.model})`,
    d.cacheHitRate === null ? "Hit n/a (usage incomplete)" : `Hit ${Math.round(d.cacheHitRate * 100)}%`,
    `$${turn.costUsd.toFixed(4)}`,
  ];
  if (d.wastedUsd !== null && d.wastedUsd > 0) parts.push(`wasted -$${d.wastedUsd.toFixed(4)}`);
  const reread = formatReread(d);
  if (reread) parts.push(reread);
  let line = parts.join(" | ");
  if (isBreak(d)) line += ` ⚠ ${d.kind}${d.jsonPath ? ` at ${d.jsonPath}` : ""}`;
  if (d.fullReprocess) line += " (whole cache dropped: hybrid model?)";
  return line;
}

export function formatExitSummary(turns: TurnRecord[], uiUrl: string): string {
  const count = turns.length;
  if (count === 0) {
    return [
      "",
      `[kvdiff] Session complete: 0 turns captured.`,
      `[kvdiff] UI: ${uiUrl}`,
    ].join("\n");
  }

  // Same rule as the session summary: warm-ups and unmeasured turns are not part of the hit rate.
  const hitRateTurns = turns.filter((t) => t.diagnosis.kind !== "FIRST_TURN" && t.diagnosis.kind !== "USAGE_UNAVAILABLE");
  const hitPrompt = hitRateTurns.reduce((acc, t) => acc + t.usage.totalPromptTokens, 0);
  const hitRead = hitRateTurns.reduce((acc, t) => acc + t.usage.cacheReadTokens, 0);
  const hitText =
    hitRateTurns.length === 0 ? "n/a" : `${Math.round((hitPrompt > 0 ? hitRead / hitPrompt : 0) * 100)}%`;
  const totalCost = turns.reduce((acc, t) => acc + t.costUsd, 0);
  const totalWasted = turns.reduce((acc, t) => acc + (t.diagnosis.wastedUsd ?? 0), 0);
  const totalRereadTokens = turns.reduce((acc, t) => acc + (t.diagnosis.wastedTokens ?? 0), 0);
  const totalRereadMs = turns.reduce((acc, t) => acc + (t.diagnosis.wastedMs ?? 0), 0);
  const breaks = turns.filter((t) => isBreak(t.diagnosis));
  const worst = [...breaks].sort(
    (a, b) =>
      (b.diagnosis.wastedUsd ?? 0) - (a.diagnosis.wastedUsd ?? 0) ||
      (b.diagnosis.wastedTokens ?? 0) - (a.diagnosis.wastedTokens ?? 0)
  )[0];

  const lines = [
    "",
    `[kvdiff] Session complete: ${count} turns | Weighted Cache Hit: ${hitText} | Spend: $${totalCost.toFixed(4)} | Wasted: $${totalWasted.toFixed(2)}`,
  ];

  if (totalRereadTokens > 0) {
    lines.push(
      `[kvdiff] Re-read after cache breaks: ${fmtInt(totalRereadTokens)} tokens${totalRereadMs > 0 ? ` (${fmtSec(totalRereadMs)} of prompt processing)` : ""}`
    );
  }

  if (worst) {
    const reread = formatReread(worst.diagnosis);
    lines.push(
      `[kvdiff] Worst break: Turn #${worst.turnIndex} (${worst.diagnosis.kind}) at ${worst.diagnosis.jsonPath ?? "$"} (byte ${worst.diagnosis.byteOffset ?? 0}) -> -$${(worst.diagnosis.wastedUsd ?? 0).toFixed(2)}${reread ? `, ${reread}` : ""}`
    );
  }
  lines.push(`[kvdiff] Inspect waterfall: ${uiUrl}`);
  return lines.join("\n");
}
