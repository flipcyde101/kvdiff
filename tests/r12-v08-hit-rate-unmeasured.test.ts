import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";

/*
 * Neon round 6 V08: a turn with no hit rate (diagnosis.cacheHitRate null: unmeasured usage, or an
 * older row whose counters this build rejects) still matched HIT_RATE_TURN and foldTurn() when its
 * break kind was not USAGE_UNAVAILABLE and it carried a prompt total. It counted as a 0% turn (the
 * NOT NULL column holds 0) and its negative cache reads entered the weighted rate, so
 * --min-hit-rate failed a session it should have judged insufficient_data.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function turn(turnIndex: number, usage: TokenUsage, kind = turnIndex === 1 ? "FIRST_TURN" : "NONE"): Omit<TurnRecord, "id"> {
  return {
    sessionId: "s",
    turnIndex,
    timestampMs: 1_000 + turnIndex,
    provider: "openai",
    endpoint: "/v1/chat/completions",
    model: "gpt-5.4",
    statusCode: 200,
    latencyMs: 10,
    healed: false,
    healChanges: [],
    usage,
    costUsd: null,
    diagnosis: { kind: kind as never, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0 },
    rawRequestBody: `{"messages":[{"role":"user","content":"hi"}${",{\"role\":\"assistant\",\"content\":\"x\"}".repeat(turnIndex - 1)}]}`,
  };
}
const full = { inputTokens: 0, cacheReadTokens: 1_000, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 1_000 };

/** Closed before its folder is removed, also when an assertion failed first. */
function track(store: KvStore): KvStore {
  let open = true;
  const close = store.close.bind(store);
  store.close = () => {
    if (open) close();
    open = false;
  };
  cleanups.push(() => store.close());
  return store;
}

function open() {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-v08-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "kv.db");
  const store = track(new KvStore(dbPath));
  store.createSession({ id: "s", label: "s", healed: false, createdAtMs: 1 });
  return { dbPath, store };
}

const rates = (store: KvStore) => {
  const s = store.getSessionSummary("s")!;
  const live = store.getLiveSessionSummary("s")!;
  return { stored: [s.hitRateTurnCount, s.avgCacheHitRate, s.weightedCacheHitRate], live: [live.hitRateTurnCount, live.avgCacheHitRate, live.weightedCacheHitRate] };
};

describe("V08: a turn without a hit rate is not a hit-rate turn", () => {
  it("an unmeasured NONE turn recorded directly", () => {
    const { store } = open();
    store.recordTurn(turn(1, full));
    store.recordTurn(turn(2, { ...full, cacheReadTokens: 0, usageAvailable: false }));
    store.recordTurn(turn(3, full));
    const r = rates(store);
    expect(r.stored).toEqual([1, 1, 1]);
    expect(r.live).toEqual(r.stored);
    store.close();
  });

  it("an older row whose cache-read counter is negative", () => {
    const { dbPath, store } = open();
    store.recordTurn(turn(1, full));
    store.recordTurn(turn(2, full));
    store.recordTurn(turn(3, full));
    store.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec(`UPDATE turns SET cost_version = NULL, usage_json = '{"inputTokens":1500,"cacheReadTokens":-500,"cacheWriteTokens":0,"outputTokens":50,"totalPromptTokens":1000}' WHERE turn_index = 2`);
    raw.close();
    const again = track(new KvStore(dbPath));
    const r = rates(again);
    expect(r.stored).toEqual([1, 1, 1]);
    expect(r.live).toEqual(r.stored);
    again.close();
  });

  it("control: measured turns, a real 0% included, are hit-rate turns", () => {
    const { store } = open();
    store.recordTurn(turn(1, full));
    store.recordTurn(turn(2, { ...full, cacheReadTokens: 0, inputTokens: 1_000 }));
    store.recordTurn(turn(3, full));
    const r = rates(store);
    expect(r.stored).toEqual([2, 0.5, 0.5]);
    expect(r.live).toEqual(r.stored);
    store.close();
  });
});
