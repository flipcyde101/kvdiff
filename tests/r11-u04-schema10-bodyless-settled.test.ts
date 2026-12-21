import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { FINGERPRINT_VERSION, promptCacheKeyId } from "../src/diff/thread.js";

/**
 * Neon U04: a schema-10 database settled its bodyless rows at that build's fingerprint version (6)
 * too, not only at 0: a turn recorded under --no-store-body, or one whose body a prune removed
 * later, keeps fp_version 6. The upgrade re-ran the fingerprint pass on every row with a version
 * other than 0, and a bodyless row cannot be recomputed: its hashed conversation key and history
 * hashes were wiped, and its conversation could no longer be linked. Only rows with a stored body
 * (and leaked raw keys) are taken again now.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const SESSION_KEY = "anthropic-session:0123456789abcdef0123456789abcdef";
const HISTORY = "m1:aaaa,bbbb";

interface Row { turn: number; key: string | null; history: string | null; fp: number; body: string }

function devDb(rows: Row[], userVersion: number): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-u04-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      explicit_key, history_hashes, cost_status, generation_status, body_status, fp_version, cost_version)
    VALUES ('p', ?, ?, 'anthropic', '/v1/messages', 'claude-sonnet-4-5', 200, 10, 0, '[]', ?, 0.01, 0.5, 0, 'NONE', ?, ?, ?, ?, 'priced', 'complete', ?, ?, 1)`);
  const u = JSON.stringify({ inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 2_100 });
  const diag = JSON.stringify({ kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 });
  for (const r of rows) insert.run(r.turn, r.turn * 1_000, u, diag, r.body, r.key, r.history, r.body ? "stored" : "not_stored", r.fp);
  db.exec(`PRAGMA user_version = ${userVersion};`);
  db.close();
  return path;
}

function stored(path: string) {
  const store = new KvStore(path);
  try {
    return (store as unknown as { db: DatabaseSync }).db
      .prepare("SELECT explicit_key AS key, history_hashes AS history, fp_version AS fp FROM turns ORDER BY turn_index")
      .all() as Array<{ key: string | null; history: string | null; fp: number | null }>;
  } finally {
    store.close();
  }
}

describe("U04: the schema-10 upgrade keeps what that build settled on bodyless rows", () => {
  it("a --no-store-body or pruned row at fp_version 6 keeps its hashed key and history hashes", () => {
    const rows = stored(devDb([{ turn: 1, key: SESSION_KEY, history: HISTORY, fp: 6, body: "" }], 10));
    expect(rows).toEqual([{ key: SESSION_KEY, history: HISTORY, fp: 6 }]);
  });

  it("control: a row with its body is recomputed, and a raw key leaked onto a bodyless row is still hashed", () => {
    const body = JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] });
    const rows = stored(devDb([
      { turn: 1, key: SESSION_KEY, history: "stale", fp: 6, body },
      { turn: 2, key: "unproven-key:acme-corp/alice", history: HISTORY, fp: 6, body: "" },
    ], 10));
    expect(rows[0].fp).toBe(FINGERPRINT_VERSION);
    expect(rows[0].history).not.toBe("stale");
    expect(rows[1]).toEqual({ key: promptCacheKeyId("unproven-key:acme-corp/alice"), history: null, fp: 0 });
  });
});
