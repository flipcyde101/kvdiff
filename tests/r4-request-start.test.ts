import { describe, expect, it } from "vitest";
import { createArrivalClock } from "../src/proxy/server.js";

/* B05 (round 4): request starts are strictly increasing in arrival order. */
describe("B05: the arrival clock never ties or reverses", () => {
  const T = Date.UTC(2026, 11, 31, 23, 59, 59, 999);

  it("more than 999 arrivals in one millisecond stay distinct and ordered", () => {
    const next = createArrivalClock(() => T);
    const starts = Array.from({ length: 5000 }, () => next());
    for (let i = 1; i < starts.length; i++) expect(starts[i]).toBeGreaterThan(starts[i - 1]);
    // the first 4096 stay inside the real millisecond (and so on the real calendar day)
    expect(Math.floor(starts[4095])).toBe(T);
  });

  it("a small backward clock step (T, T+1, T) keeps arrival order", () => {
    const clock = [T, T + 1, T, T + 1, T + 2];
    const next = createArrivalClock(() => clock.shift()!);
    const starts = Array.from({ length: 5 }, () => next());
    for (let i = 1; i < starts.length; i++) expect(starts[i]).toBeGreaterThan(starts[i - 1]);
    expect(starts[0]).toBe(T);
    expect(starts[4]).toBe(T + 2);
  });

  it("a large backward adjustment (over a second) follows the real clock", () => {
    const clock = [T, T - 3_600_000];
    const next = createArrivalClock(() => clock.shift()!);
    expect(next()).toBe(T);
    expect(next()).toBe(T - 3_600_000);
  });
});
