import type { TokenUsage, UsageCounters } from "./types.js";

export type UsageCounterName = keyof UsageCounters;

const COUNTER_ORDER: UsageCounterName[] = ["prompt", "cacheRead", "cacheWrite", "output"];

/** Human names used in summaries ("prompt, cache-read"). */
export const COUNTER_LABEL: Record<UsageCounterName, string> = {
  prompt: "prompt",
  cacheRead: "cache-read",
  cacheWrite: "cache-write",
  output: "output",
};

/**
 * Which counters a turn's usage actually carries. Usage recorded before per-counter tracking
 * (no `reported` field) is all-or-nothing on `usageAvailable`.
 */
export function usageCounters(u: TokenUsage): UsageCounters {
  if (u.reported) return u.reported;
  const all = u.usageAvailable !== false;
  return { prompt: all, cacheRead: all, cacheWrite: all, output: all };
}

/** Enough counters to measure the cache: the prompt size and how much of it was read or written. */
export function cacheMeasured(u: TokenUsage): boolean {
  if (u.usageAvailable === false) return false;
  const c = usageCounters(u);
  return c.prompt && c.cacheRead && c.cacheWrite;
}

/** Enough counters to price the turn: everything the cache needs plus output tokens. */
export function costMeasured(u: TokenUsage): boolean {
  return cacheMeasured(u) && usageCounters(u).output;
}

/** Counters the provider did not report, in a stable order. */
export function missingCounters(u: TokenUsage): UsageCounterName[] {
  const c = usageCounters(u);
  return COUNTER_ORDER.filter((k) => !c[k]);
}
