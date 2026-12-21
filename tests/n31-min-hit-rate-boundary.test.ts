import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { evaluateCiGates } from "../src/cli.js";
import type { SessionSummary } from "../src/types.js";

/**
 * N31: `--min-hit-rate` compared `rate * 100 < threshold`. A hit rate that is exactly the
 * threshold then failed whenever the multiplication lost a bit: 0.58 * 100 is 57.99999999999999,
 * so a session at exactly 58% failed `--min-hit-rate 58` (also 29% and 57%, and many fractional
 * thresholds either way round).
 */
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const gate = (rate: number, minHitRate: number) =>
  evaluateCiGates({ turnCount: 2, breakCount: 0, compactionCount: 0, weightedCacheHitRate: rate } as unknown as SessionSummary, {
    failOnBreak: false,
    minHitRate,
  });

describe("N31: a hit rate exactly at the threshold passes", () => {
  it("the reviewer's 58%, 29% and 57%", () => {
    expect(gate(5800 / 10000, 58)).toMatchObject({ status: "passed", reasons: [] });
    expect(gate(29 / 100, 29).status).toBe("passed");
    expect(gate(57 / 100, 57).status).toBe("passed");
  });

  it("every whole percentage, for several prompt sizes", () => {
    for (let pct = 0; pct <= 100; pct++) {
      for (const total of [100, 1000, 10_000, 1_000_000, 3_000_000_000]) {
        expect(gate((pct * total) / 100 / total, pct).status, `${pct}% of ${total}`).toBe("passed");
      }
    }
  });

  it("fractional thresholds too", () => {
    for (const [hits, total, pct] of [
      [9, 1000, 0.9],
      [11, 1000, 1.1],
      [999, 1000, 99.9],
      [575, 1000, 57.5],
      [3333, 10_000, 33.33],
      [1, 3, 33.333333333333336],
    ] as const) {
      expect(gate(hits / total, pct).status, `${hits}/${total} vs ${pct}`).toBe("passed");
    }
  });

  it("one token short still fails, also on a very large session", () => {
    // the message never prints the threshold itself as the failing rate ("58.0% is below 58%")
    expect(gate(5799 / 10000, 58)).toMatchObject({ status: "failed", reasons: ["weighted cache hit rate 57.9% is below --min-hit-rate 58%"] });
    expect(gate((58e9 - 1) / 1e11, 58).reasons).toEqual(["weighted cache hit rate 57.9% is below --min-hit-rate 58%"]);
    expect(gate(0.57995, 57.999).reasons).toEqual(["weighted cache hit rate 57.9% is below --min-hit-rate 57.999%"]);
    expect(gate(0.579, 57.95).reasons).toEqual(["weighted cache hit rate 57.9% is below --min-hit-rate 57.95%"]);
    expect(gate(0.4567, 80).reasons).toEqual(["weighted cache hit rate 45.7% is below --min-hit-rate 80%"]);
    expect(gate(28 / 100, 29).status).toBe("failed");
    expect(gate((58e9 - 1) / 1e11, 58).status).toBe("failed");
    expect(gate((999e9 - 1) / 1e12, 99.9).status).toBe("failed");
    expect(gate(0, 0).status).toBe("passed");
    expect(gate(0, 0.001).status).toBe("failed");
    expect(gate(1, 100).status).toBe("passed");
  });

  it("through the store: 5,800 of 10,000 prompt tokens read from cache passes --min-hit-rate 58", () => {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    store.createSession({ id: "s", label: "gate", healed: false });
    const add = (turnIndex: number, kind: "FIRST_TURN" | "NONE", prompt: number, read: number) =>
      store.recordTurn({
        sessionId: "s",
        turnIndex,
        timestampMs: 1_766_000_000_000 + turnIndex * 1_000,
        provider: "openai",
        endpoint: "/v1/chat/completions",
        model: "gpt-5.4",
        statusCode: 200,
        latencyMs: 50,
        healed: false,
        healChanges: [],
        usage: { inputTokens: prompt - read, cacheReadTokens: read, cacheWriteTokens: 0, outputTokens: 20, totalPromptTokens: prompt, usageAvailable: true },
        costUsd: 0.01,
        diagnosis: { kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: prompt > 0 ? read / prompt : 0 },
        rawRequestBody: `{"messages":[{"role":"user","content":"${turnIndex}"}]}`,
      });
    add(1, "FIRST_TURN", 10_000, 0);
    add(2, "NONE", 10_000, 5_800);
    const summary = store.getSessionSummary("s")!;
    expect(summary.weightedCacheHitRate).toBe(0.58);
    expect(evaluateCiGates(summary, { failOnBreak: false, minHitRate: 58 }).status).toBe("passed");
    expect(evaluateCiGates(summary, { failOnBreak: false, minHitRate: 58.01 }).status).toBe("failed");
  });
});
