import { afterEach, describe, expect, it, vi } from "vitest";
import { createReconcileScheduler, mergeSessions, sessionsNeedFollowUp } from "../ui/src/sessionTurns.js";

/*
 * M16 (round 4): every completed sessions refresh that is still ambiguous schedules a coalesced
 * reconciliation, follow-ups included, with backoff under sustained activity; an unambiguous
 * refresh resets the backoff.
 */
afterEach(() => {
  vi.useRealTimers();
});

describe("M16: reconciliation keeps going until a snapshot is unambiguous", () => {
  it("coalesces requests, backs off while ambiguous, and resets once settled", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const r = createReconcileScheduler(run, { baseDelayMs: 100, maxDelayMs: 800 });
    r.ambiguous();
    r.ambiguous(); // coalesced into the pending run
    vi.advanceTimersByTime(99);
    expect(run).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    // The follow-up was ambiguous again: scheduled, with a longer delay.
    r.ambiguous();
    vi.advanceTimersByTime(199);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(2);
    for (const delay of [400, 800, 800]) {
      r.ambiguous();
      vi.advanceTimersByTime(delay);
    }
    expect(run).toHaveBeenCalledTimes(5);
    r.settled();
    r.ambiguous();
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(6);
    r.ambiguous();
    r.cancel();
    vi.advanceTimersByTime(10_000);
    expect(run).toHaveBeenCalledTimes(6);
  });

  it("the review's sequence: an overlapping follow-up no longer resurrects a deleted session for good", () => {
    vi.useFakeTimers();
    const s = (id: string, turnCount: number) => ({ id, turnCount });
    // What each refresh sees: [snapshot, live updates that overlapped it].
    const refreshes: Array<[Array<{ id: string; turnCount: number }>, Array<{ id: string; turnCount: number }>]> = [
      [[s("A", 1)], [s("A", 2)]], // initial refresh overlaps an ambiguous live update
      [[s("A", 2)], [s("B", 4)]], // follow-up: B updated live, then deleted by another connection
      [[s("A", 2)], []], // quiet reconciliation: B is gone
    ];
    let shown: Array<{ id: string; turnCount: number }> = [];
    const reconcile = createReconcileScheduler(() => refresh(), { baseDelayMs: 50, maxDelayMs: 400 });
    const refresh = () => {
      const [snapshot, live] = refreshes.shift()!;
      shown = mergeSessions(snapshot, live);
      if (sessionsNeedFollowUp(snapshot, live)) reconcile.ambiguous();
      else reconcile.settled();
    };
    refresh();
    vi.advanceTimersByTime(50);
    expect(shown.map((x) => x.id)).toEqual(["B", "A"]); // B merged back by the overlapping follow-up
    vi.advanceTimersByTime(100);
    expect(shown.map((x) => x.id)).toEqual(["A"]);
    expect(refreshes).toHaveLength(0);
  });
});
