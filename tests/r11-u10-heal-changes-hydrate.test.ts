import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/**
 * Neon U10: a stored heal record that is not JSON, or not a list, is read as no record everywhere.
 * The fingerprint pass already tolerated it (parseHealChanges), but reading the turn back threw a
 * SyntaxError, or a TypeError in splitHealNotes(), on every session read and report.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function dbWith(changes: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-u10-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 1, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      explicit_key, cost_status, generation_status, body_status)
    VALUES ('p', ?, ?, 'openai', '/v1/chat/completions', 'gpt-5.4', 200, 10, 1, ?, ?, 0.01, 0.5, 0, 'FIRST_TURN', ?, '', NULL, 'priced', 'complete', 'not_stored')`);
  const usage = JSON.stringify({ inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 100 });
  const diag = JSON.stringify({ kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0 });
  changes.forEach((c, i) => insert.run(i + 1, (i + 1) * 1_000, c, usage, diag));
  db.close();
  return path;
}

describe("U10: an unreadable heal record never breaks reading the turn", () => {
  it("not JSON, null, an object, a list with non-strings: read as their string entries or none", () => {
    const store = new KvStore(dbWith(["not json", "null", "{}", '["reordered 2 tool definitions by name", 7]']));
    cleanups.push(() => store.close());
    const turns = store.getSessionTurns("p");
    expect(turns.map((t) => t.healChanges)).toEqual([[], [], [], ["reordered 2 tool definitions by name"]]);
    expect(store.getSessionTurnSummaries("p")).toHaveLength(4);
  });

  it("control: a readable record is returned as stored", () => {
    const store = new KvStore(dbWith(['["injected stable prompt_cache_key (kvdiff-p)"]']));
    cleanups.push(() => store.close());
    expect(store.getSessionTurns("p")[0].healChanges).toEqual(["injected stable prompt_cache_key (kvdiff-p)"]);
  });
});
