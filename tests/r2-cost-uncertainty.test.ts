import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { formatExitSummary } from "../src/launcher/hud.js";
import { effectivePromptTokens } from "../src/usage.js";
import type { TurnRecord } from "../src/types.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function haikuTurn(turnIndex: number, split: { w5: number; w1: number }): Omit<TurnRecord, "id"> {
  return {
    sessionId: "u",
    turnIndex,
    timestampMs: 1_766_000_000_000 + turnIndex,
    provider: "anthropic",
    endpoint: "/v1/messages",
    model: "claude-haiku-5-5",
    statusCode: 200,
    latencyMs: 10,
    healed: false,
    healChanges: [],
    usage: {
      inputTokens: 1_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 60_000,
      cacheWrite5mTokens: split.w5,
      cacheWrite1hTokens: split.w1,
      outputTokens: 0,
      totalPromptTokens: 61_000,
      usageAvailable: true,
      reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true },
    },
    costUsd: null,
    diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0 },
    rawRequestBody: '{"messages":[{"role":"user","content":"x"}]}',
  };
}

describe("M11 / N05: a cost resting on contradictory counters is persisted as uncertain", () => {
  it("records the reconciled tier and keeps the reasons across a reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-m11-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "kv.db");
    const store = new KvStore(dbPath);
    const saved = store.recordTurn(haikuTurn(1, { w5: 20_000, w1: 80_000 }));
    expect(saved.costUsd).toBeCloseTo((1_000 * 0.5 + 20_000 * 0.625 + 80_000 * 1) / 1e6, 12);
    expect(saved.costUncertainReasons).toEqual(["CACHE_WRITE_SPLIT_ABOVE_TOTAL", "CONTEXT_TIER_INDETERMINATE"]);
    const clean = store.recordTurn(haikuTurn(2, { w5: 60_000, w1: 0 }));
    expect(clean.costUncertainReasons).toBeUndefined();
    store.close();
    const reopened = new KvStore(dbPath);
    const turns = reopened.getSessionTurnSummaries("u");
    expect(turns[0].costUncertainReasons).toEqual(["CACHE_WRITE_SPLIT_ABOVE_TOTAL", "CONTEXT_TIER_INDETERMINATE"]);
    expect(turns[1].costUncertainReasons).toBeUndefined();
    expect(reopened.getSessionTurns("u")[0].costUncertainReasons).toEqual(saved.costUncertainReasons);
    reopened.close();
  });
});

describe("N05: hit rates use the same effective prompt size as the price", () => {
  it("a measured non-warm-up with 10,000 reads, 71,000 reported and 111,000 reconciled tokens", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-n05-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "kv.db");
    const store = new KvStore(dbPath);
    store.recordTurn(haikuTurn(1, { w5: 60_000, w1: 0 }));
    const second = haikuTurn(2, { w5: 20_000, w1: 80_000 });
    second.usage = { ...second.usage, cacheReadTokens: 10_000, totalPromptTokens: 71_000 };
    second.diagnosis = { ...second.diagnosis, kind: "NONE", cacheHitRate: 10_000 / 111_000 };
    store.recordTurn(second);
    const expected = 10_000 / 111_000;
    expect(store.getLiveSessionSummary("u")!.weightedCacheHitRate).toBeCloseTo(expected, 12);
    expect(store.getSessionSummary("u")!.weightedCacheHitRate).toBeCloseTo(expected, 12);
    const turns = store.getSessionTurnSummaries("u");
    // The reported size is kept; the effective size is stored next to it.
    expect(turns[1].usage.totalPromptTokens).toBe(71_000);
    expect(turns[1].usage.effectivePromptTokens).toBe(111_000);
    expect(formatExitSummary(turns, "ui")).toContain("Weighted Cache Hit: 9%");
    store.close();
    const reopened = new KvStore(dbPath);
    expect(reopened.getSessionSummary("u")!.weightedCacheHitRate).toBeCloseTo(expected, 12);
    reopened.close();
  });

  it("a diagnosis bounds the expected cache by the effective prompt sizes", () => {
    const prev = haikuTurn(1, { w5: 20_000, w1: 80_000 });
    prev.usage = { ...prev.usage, cacheReadTokens: 10_000, totalPromptTokens: 71_000 };
    expect(effectivePromptTokens(prev.usage)).toBe(111_000);
    // No contradiction: the reported prompt stands.
    expect(effectivePromptTokens({ ...prev.usage, cacheWrite5mTokens: 60_000, cacheWrite1hTokens: 0 })).toBe(71_000);
  });
});

