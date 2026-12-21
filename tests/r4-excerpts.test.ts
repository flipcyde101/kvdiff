import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/**
 * Fourth review, H5 and D06: a database the previous 0.2 build already migrated (fingerprints set,
 * no excerpt provenance) still has its unverifiable excerpts tracked, so a prune clears them; and the
 * every-open scrub stays on indexes instead of scanning settled history.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const SCHEMA_012 = `
  CREATE TABLE sessions (id TEXT PRIMARY KEY, label TEXT NOT NULL, command TEXT, healed INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL);
  CREATE TABLE turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL,
    timestamp_ms INTEGER NOT NULL, provider TEXT NOT NULL, endpoint TEXT NOT NULL, model TEXT NOT NULL,
    status_code INTEGER NOT NULL, latency_ms INTEGER NOT NULL, healed INTEGER NOT NULL DEFAULT 0,
    heal_changes_json TEXT NOT NULL, usage_json TEXT NOT NULL, cost_usd REAL NOT NULL,
    cache_hit_rate REAL NOT NULL, wasted_usd REAL NOT NULL, break_kind TEXT NOT NULL,
    diagnosis_json TEXT NOT NULL, raw_request_body TEXT NOT NULL
  );
`;
const usage = JSON.stringify({ inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 });
const body = (n: number) =>
  JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "secret task" }, { role: "assistant", content: `step ${n}` }] });

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r4-excerpts-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "db.db");
}

/** 0.1.2: turn 2's excerpts were cut from turn 1's body and it did not record its baseline. */
function db012(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA_012);
  db.prepare("INSERT INTO sessions VALUES ('s', 's', NULL, 0, 1)").run();
  const insert = db.prepare(
    "INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms, healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body) VALUES ('s', ?, ?, 'anthropic', '/v1/messages', 'claude-sonnet-4-5', 200, 10, 0, '[]', ?, 0.01, 0.9, ?, ?, ?, ?)"
  );
  const first = { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 };
  const miss = {
    kind: "HISTORY_MUTATED", byteOffset: 40, jsonPath: "messages[1].content", prevSnippet: "SECRET-FROM-TURN-1",
    currSnippet: "SECRET-FROM-TURN-2", summary: "", wastedUsd: 0.01, wastedTokens: 1_000, cacheHitRate: 0.9,
  };
  insert.run(1, 1_766_000_000_000, usage, 0, "FIRST_TURN", JSON.stringify(first), body(1));
  insert.run(2, 1_766_000_001_000, usage, 0.01, "HISTORY_MUTATED", JSON.stringify(miss), body(2));
  insert.run(3, 1_766_000_002_000, usage, 0, "NONE", JSON.stringify({ ...first, kind: "NONE" }), body(3));
  db.close();
}

/**
 * What the previous 0.2 build left after migrating a 0.1.2 database: fingerprints recomputed
 * (fp_version set), no excerpt provenance anywhere, user_version 3, no columns added since.
 */
function asPreviousBuild(path: string): void {
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  const cols = (db.prepare("PRAGMA table_info(turns)").all() as Array<{ name: string }>).map((c) => c.name);
  const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'turns' AND sql IS NOT NULL").all() as Array<{ name: string }>).map((r) => r.name);
  for (const name of indexes) if (!["idx_turns_session_turn", "idx_turns_fp_pending"].includes(name)) db.exec(`DROP INDEX ${name}`);
  db.exec("UPDATE turns SET diagnosis_json = json_remove(diagnosis_json, '$.excerptProvenance')");
  for (const c of ["cost_version", "excerpt_unverified"]) if (cols.includes(c)) db.exec(`ALTER TABLE turns DROP COLUMN ${c}`);
  db.exec("PRAGMA user_version = 3");
  db.close();
}

function excerpts(path: string): string[] {
  const db = new DatabaseSync(path);
  try {
    const rows = db.prepare("SELECT diagnosis_json FROM turns ORDER BY turn_index").all() as Array<{ diagnosis_json: string }>;
    return rows.flatMap((r) => {
      const d = JSON.parse(r.diagnosis_json) as { prevSnippet?: string; currSnippet?: string };
      return [d.prevSnippet ?? "", d.currSnippet ?? ""].filter((s) => s !== "");
    });
  } finally {
    db.close();
  }
}

describe("H5: 0.1.2 -> previous 0.2 build -> this build -> prune -> reopen twice", () => {
  it("no dependent excerpt survives, and the preview lists the same turns as the run", () => {
    const path = tmp();
    db012(path);
    asPreviousBuild(path);
    expect(excerpts(path)).toEqual(["SECRET-FROM-TURN-1", "SECRET-FROM-TURN-2"]);
    for (let open = 0; open < 2; open++) new KvStore(path).close();
    // All bodies are still stored, so nothing has been cleared yet.
    expect(excerpts(path)).toEqual(["SECRET-FROM-TURN-1", "SECRET-FROM-TURN-2"]);

    const store = new KvStore(path);
    cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
    const preview = store.pruneBodies({ keepPerSession: 0, cutoffMs: 1_766_000_000_500, dryRun: true });
    const result = store.pruneBodies({ keepPerSession: 0, cutoffMs: 1_766_000_000_500 });
    expect(preview.excerptTurns).toEqual(result.excerptTurns);
    expect(result.excerptTurns).toEqual([{ sessionId: "s", turnIndexes: [2] }]);
    store.close();
    expect(excerpts(path)).toEqual([]);
    for (let open = 0; open < 2; open++) {
      new KvStore(path).close();
      expect(excerpts(path)).toEqual([]);
    }
  });

  it("a source body already missing when this build first opens the database clears them", () => {
    const path = tmp();
    db012(path);
    asPreviousBuild(path);
    const db = new DatabaseSync(path);
    db.exec("UPDATE turns SET raw_request_body = '', raw_request_body_gz = NULL WHERE turn_index = 1");
    db.close();
    new KvStore(path).close();
    expect(excerpts(path)).toEqual([]);
  });
});

describe("D06: the every-open excerpt scrub uses indexes, not a scan of settled history", () => {
  it("query plans for the provenance and missing-body lookups use their partial indexes", () => {
    const path = tmp();
    db012(path);
    const store = new KvStore(path);
    cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
    const plan = store.explainExcerptScrub();
    expect(plan).toMatch(/idx_turns_excerpt_unverified/);
    expect(plan).toMatch(/idx_turns_no_body/);
    expect(plan).not.toMatch(/SCAN turns(?! USING)/);
  });
});
