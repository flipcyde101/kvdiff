import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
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
