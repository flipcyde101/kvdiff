import { afterEach, describe, expect, it, vi } from "vitest";
import { createReconcileScheduler } from "../ui/src/sessionTurns.js";

/*
 * C05 (round 5): a reconciliation timer never outlives the ambiguity that scheduled it. An
 * unambiguous refresh cancels it, and a timer that fires while a sessions fetch is already in
 * flight leaves that fetch alone (its own outcome decides whether to reconcile again).
 */
afterEach(() => {
  vi.useRealTimers();
});

describe("C05: obsolete reconciliation timers", () => {
  it("settled() cancels a pending reconciliation", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const r = createReconcileScheduler(run, { baseDelayMs: 250 });
    r.ambiguous();
    vi.advanceTimersByTime(100);
    r.settled();
    vi.advanceTimersByTime(1_000);
    expect(run).not.toHaveBeenCalled();
    // and the next ambiguity starts from the base delay again
    r.ambiguous();
    vi.advanceTimersByTime(250);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a timer that fires during an active fetch does not start (and abort) another", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    let busy = false;
    const r = createReconcileScheduler(run, { baseDelayMs: 250, busy: () => busy });
    r.ambiguous();
    busy = true; // another refresh begins before the timer fires
    vi.advanceTimersByTime(250);
    expect(run).not.toHaveBeenCalled();
    // that refresh ends ambiguous: a new reconciliation is scheduled as usual
    busy = false;
    r.ambiguous();
    vi.advanceTimersByTime(500);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
