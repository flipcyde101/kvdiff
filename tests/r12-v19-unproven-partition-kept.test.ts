import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { promptCacheKeyId } from "../src/diff/thread.js";

/*
 * Neon V19: upgrading a schema-10 or schema-11 database took every bodyless row with an
 * `unproven-key:` key again, so a row holding its own minted partition (healed, no usable heal
 * record) lost its history hashes and settled at fp_version 0, unlike every other bodyless row of
 * that build. Schema 11 already settled those keys (T01); from schema 10 only a key the pass would
 * change (a raw client key that build kept as written) is taken again.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

interface Row { turn: number; healed: number; key: string }

function devDb(rows: Row[], userVersion: number): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-v19-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      explicit_key, history_hashes, cost_status, generation_status, body_status, fp_version, cost_version)
    VALUES ('p', ?, ?, 'openai', '/v1/chat/completions', 'gpt-5.4', 200, 10, ?, '[]', ?, 0.01, 0.5, 0, 'NONE', ?, '', ?, 'm1:abc', 'priced', 'complete', 'not_stored', 6, 1)`);
  const u = JSON.stringify({ inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 2_100 });
  const diag = JSON.stringify({ kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 });
  for (const r of rows) insert.run(r.turn, r.turn * 1_000, r.healed, u, diag, r.key);
  db.exec(`PRAGMA user_version = ${userVersion};`);
  db.close();
  return path;
}

function stored(path: string) {
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  try {
    return db.prepare("SELECT explicit_key, history_hashes, fp_version FROM turns ORDER BY turn_index").all() as Array<{
      explicit_key: string | null;
      history_hashes: string | null;
      fp_version: number | null;
    }>;
  } finally {
    db.close();
  }
}

describe("V19: a bodyless row on its own minted partition keeps its fingerprint", () => {
  for (const version of [10, 11]) {
    it(`schema ${version}`, () => {
      expect(stored(devDb([{ turn: 2, healed: 1, key: "unproven-key:2" }], version))).toEqual([
        { explicit_key: "unproven-key:2", history_hashes: "m1:abc", fp_version: 6 },
      ]);
    });
  }

  it("control (T01): from schema 10 a raw client key spelled that way is still hashed", () => {
    const [row] = stored(devDb([{ turn: 3, healed: 0, key: "unproven-key:acme-corp/alice" }], 10));
    expect(row!.explicit_key).toBe(promptCacheKeyId("unproven-key:acme-corp/alice"));
  });
});
