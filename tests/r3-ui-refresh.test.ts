import { afterEach, describe, expect, it, vi } from "vitest";
import { startRecoveryProbe } from "../ui/src/recoveryProbe.js";
import { mergeSessions, sessionsNeedFollowUp } from "../ui/src/sessionTurns.js";
import { deferred } from "./helpers/http.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("A09: the recovery poll never cancels its own outstanding load", () => {
  it("a sessions API that answers after 6 s still completes the recovery", async () => {
    vi.useFakeTimers();
    const answers: Array<ReturnType<typeof deferred<void>>> = [];
    const completed: number[] = [];
    const load = vi.fn(() => {
      const d = deferred<void>();
      answers.push(d);
      const n = answers.length;
      return d.promise.then(() => completed.push(n));
    });
    const stop = startRecoveryProbe(load, { intervalMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(load).toHaveBeenCalledTimes(1);
    // The API is slow (6 s): the next tick at 10 s must not start (and so cancel) another load.
    setTimeout(() => answers[0].resolve(), 6_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(completed).toEqual([1]);
    // Settled: the following tick probes again.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(load).toHaveBeenCalledTimes(2);
    stop();
    answers[1].resolve();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("skips ticks while another sessions request (a user refresh) is outstanding", async () => {
    vi.useFakeTimers();
    let busy = true;
    const load = vi.fn(async () => {});
    const stop = startRecoveryProbe(load, { intervalMs: 5_000, isBusy: () => busy });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(load).not.toHaveBeenCalled();
    busy = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(load).toHaveBeenCalledTimes(1);
    stop();
  });

  it("a failed load does not stop the poll", async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => {
      throw new Error("offline");
    });
    const stop = startRecoveryProbe(load, { intervalMs: 5_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(load).toHaveBeenCalledTimes(2);
    stop();
  });
});

describe("M16: overlapping live updates trigger one authoritative follow-up refresh", () => {
  const s = (id: string, turnCount: number) => ({ id, turnCount });

  it("a session updated live and then deleted before the snapshot: merged back now, so refresh again", () => {
    const snapshot = [s("B", 2)];
    const live = [s("A", 5)]; // A was updated, then removed by another connection
    expect(mergeSessions(snapshot, live).map((x) => x.id)).toEqual(["A", "B"]);
    expect(sessionsNeedFollowUp(snapshot, live)).toBe(true);
    // The follow-up snapshot no longer lists A and saw no overlap: A is gone.
    expect(mergeSessions(snapshot, [])).toEqual(snapshot);
    expect(sessionsNeedFollowUp(snapshot, [])).toBe(false);
  });

  it("a reused session ID with fewer turns than the old live summary needs the follow-up too", () => {
    expect(mergeSessions([s("A", 1)], [s("A", 7)])[0].turnCount).toBe(7);
    expect(sessionsNeedFollowUp([s("A", 1)], [s("A", 7)])).toBe(true);
  });

  it("no overlap, or a live update the snapshot already reflects, needs no follow-up", () => {
    expect(sessionsNeedFollowUp([s("A", 3)], [])).toBe(false);
    expect(sessionsNeedFollowUp([s("A", 3)], [s("A", 3)])).toBe(false);
  });
});
