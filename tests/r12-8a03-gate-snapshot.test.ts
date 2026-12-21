import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateSessionGates } from "../src/cli.js";
import { KvStore } from "../src/store.js";

/*
 * Astra 8A03 (round 12): the compaction gate judged a turn list and a session summary read at two
 * different moments, so nothing tied the turns to the summary's count. Wrap mode now reads both in
 * one database snapshot: a turn another process records between the two reads is in neither.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const diag = JSON.stringify({ kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "hit", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.95 });
const usage = JSON.stringify({ inputTokens: 100, cacheReadTokens: 1_900, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 2_000 });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-8a03s-"));
  const store = new KvStore(join(dir, "k.db"));
  const writer = new DatabaseSync(join(dir, "k.db"));
  cleanups.push(() => {
    try { store.close(); } catch { /* closed */ }
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  });
  writer.prepare("INSERT INTO sessions VALUES ('s', 's', NULL, 0, 0)").run();
  const insert = writer.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, request_started_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, body_status)
    VALUES ('s', ?, ?, ?, 'openai', '/v1/chat/completions', 'gpt-5.4', 200, 10, 0, '[]', ?, 0.001, 0.95, 0, 'NONE', ?, '', 'priced', 'complete', 'not_stored')`);
  const record = (i: number) => insert.run(i, 1_766_000_000_000 + i, 1_766_000_000_000 + i, usage, diag);
  return { store, record };
}

describe("8A03: the compaction gate reads the summary and the turns in one snapshot", () => {
  it("a turn recorded between the two reads is in neither", () => {
    const { store, record } = setup();
    record(1);
    record(2);
    // Another process records turn 3 after the turns are read and before the summary is.
    const summaryOf = store.getSessionSummary.bind(store);
    let fired = false;
    store.getSessionSummary = (id: string) => {
      if (!fired) {
        fired = true;
        record(3);
      }
      return summaryOf(id);
    };
    const gate = evaluateSessionGates(store, "s", { failOnBreak: false, failOnCompaction: true });
    expect(fired).toBe(true);
    expect(gate).toEqual({ status: "passed", passed: true, reasons: [] });
  });

  it("control: with nothing recorded in between the gate passes on the same turns", () => {
    const { store, record } = setup();
    record(1);
    record(2);
    expect(evaluateSessionGates(store, "s", { failOnBreak: false, failOnCompaction: true })).toEqual({ status: "passed", passed: true, reasons: [] });
  });
});
