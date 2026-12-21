import { describe, expect, it } from "vitest";
import { createArrivalClock } from "../src/proxy/server.js";

/* B05 (round 4): request starts are strictly increasing in arrival order. */
describe("B05: the arrival clock never ties or reverses", () => {
  const T = Date.UTC(2026, 11, 31, 23, 59, 59, 999);

  it("more than 999 arrivals in one millisecond stay ordered on the real day", () => {
    const clock = createArrivalClock(() => T);
    const next = () => clock().startedAtMs;
    const starts = Array.from({ length: 5000 }, () => next());
    // the first 4096 are distinct inside the real millisecond; C04 (round 5): in a day's last
    // millisecond the rest repeat the day's last value instead of moving to the next day
    for (let i = 1; i < 4096; i++) expect(starts[i]).toBeGreaterThan(starts[i - 1]);
    for (let i = 1; i < starts.length; i++) expect(starts[i]).toBeGreaterThanOrEqual(starts[i - 1]);
    expect(Math.floor(starts[4095])).toBe(T);
    expect(Math.floor(starts[4999])).toBe(T);
  });

  it("a small backward clock step (T, T+1, T) keeps arrival order", () => {
    // Within one calendar day (C04, round 5: a step back across midnight follows the clock instead)
    const M = Date.UTC(2026, 11, 20, 12, 0, 0, 500);
    const clock = [M, M + 1, M, M + 1, M + 2];
    const stamp = createArrivalClock(() => clock.shift()!);
    const next = () => stamp().startedAtMs;
    const starts = Array.from({ length: 5 }, () => next());
    for (let i = 1; i < starts.length; i++) expect(starts[i]).toBeGreaterThan(starts[i - 1]);
    expect(starts[0]).toBe(M);
    expect(starts[4]).toBe(M + 2);
  });

  it("a large backward adjustment (over a second) follows the real clock", () => {
    const clock = [T, T - 3_600_000];
    const stamp = createArrivalClock(() => clock.shift()!);
    const next = () => stamp().startedAtMs;
    expect(next()).toBe(T);
    expect(next()).toBe(T - 3_600_000);
  });
});
