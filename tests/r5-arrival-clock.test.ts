import { describe, expect, it } from "vitest";
import { createArrivalClock } from "../src/proxy/server.js";

/*
 * B05 / C04 (round 5): backward clock steps are measured between RAW clock samples, every stamp
 * keeps its raw sample for elapsed time, and an ordering value never moves a request onto a
 * different UTC calendar day than its real clock.
 */
const DAY = 86_400_000;
const utcDay = (ms: number) => Math.floor(ms / DAY);
const T = Date.UTC(2026, 11, 31, 23, 59, 59, 999);

function run(samples: number[]) {
  const clock = [...samples];
  const next = createArrivalClock(() => clock.shift()!);
  return samples.map(() => next());
}

describe("B05 (round 5): an exact one-second backward step keeps arrival order", () => {
  it("the reviewer's T, T, T-1000 sequence", () => {
    const base = Date.UTC(2026, 11, 20, 12, 0, 0, 0);
    const s = run([base, base, base - 1000]);
    expect(s[1].startedAtMs).toBeGreaterThan(s[0].startedAtMs);
    expect(s[2].startedAtMs).toBeGreaterThan(s[1].startedAtMs);
  });

  it("a step of more than one second, measured between raw samples, is followed", () => {
    const base = Date.UTC(2026, 11, 20, 12, 0, 0, 0);
    const s = run([base, base, base - 1001]);
    expect(s[2].startedAtMs).toBe(base - 1001);
  });

  it("every stamp keeps the raw clock sample it was taken from", () => {
    const base = Date.UTC(2026, 11, 20, 12, 0, 0, 0);
    const samples = [base, base, base + 1, base - 5, base + 7];
    expect(run(samples).map((s) => s.realMs)).toEqual(samples);
  });
});

describe("C04 (round 5): ordering never moves a request across a calendar day", () => {
  it("4,097 or more arrivals in the last millisecond of a day stay on that day", () => {
    const s = run(Array.from({ length: 5000 }, () => T));
    for (const stamp of s) expect(utcDay(stamp.startedAtMs)).toBe(utcDay(T));
    // inside the day's last millisecond, strictly increasing while a double can still tell them apart
    for (let i = 1; i < 4096; i++) expect(s[i].startedAtMs).toBeGreaterThan(s[i - 1].startedAtMs);
    for (let i = 1; i < s.length; i++) expect(s[i].startedAtMs).toBeGreaterThanOrEqual(s[i - 1].startedAtMs);
  });

  it("a small backward step across midnight follows the real clock's day", () => {
    const midnight = Date.UTC(2027, 0, 1, 0, 0, 0, 0);
    const s = run([midnight, midnight - 1]);
    expect(s[0].startedAtMs).toBe(midnight);
    expect(utcDay(s[1].startedAtMs)).toBe(utcDay(midnight - 1));
    expect(s[1].startedAtMs).toBe(midnight - 1);
  });
});
