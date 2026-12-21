import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import { extractConversationFingerprint, FINGERPRINT_VERSION } from "../src/diff/thread.js";
import type { ProviderKind } from "../src/types.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function tmpDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-migr-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "kv.db");
}

const oldHash = (v: unknown): string =>
  createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v), "utf8").digest("hex").slice(0, 16);

/** kvdiff 0.1.2: no fingerprint, cost component, lineage or status columns; no user_version. */
const SCHEMA_012 = `
  CREATE TABLE sessions (id TEXT PRIMARY KEY, label TEXT NOT NULL, command TEXT, healed INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL);
  CREATE TABLE turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL,
    timestamp_ms INTEGER NOT NULL, provider TEXT NOT NULL, endpoint TEXT NOT NULL, model TEXT NOT NULL,
    status_code INTEGER NOT NULL, latency_ms INTEGER NOT NULL, healed INTEGER NOT NULL DEFAULT 0,
    heal_changes_json TEXT NOT NULL, usage_json TEXT NOT NULL, cost_usd REAL NOT NULL,
    cache_hit_rate REAL NOT NULL, wasted_usd REAL NOT NULL, break_kind TEXT NOT NULL,
    diagnosis_json TEXT NOT NULL, raw_request_body TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id));
  CREATE INDEX idx_turns_session_turn ON turns (session_id, turn_index);
`;
/** The build before 61dd28e: fingerprints (old shorthand hash), cost components, cost status; user_version 1. */
const ADD_PRE_61DD = `
  ALTER TABLE turns ADD COLUMN raw_request_body_gz BLOB;
  ALTER TABLE turns ADD COLUMN explicit_key TEXT;
  ALTER TABLE turns ADD COLUMN first_user_hash TEXT;
  ALTER TABLE turns ADD COLUMN system_hash TEXT;
  ALTER TABLE turns ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE turns ADD COLUMN cache_read_cost_usd REAL NOT NULL DEFAULT 0;
  ALTER TABLE turns ADD COLUMN cache_write_cost_usd REAL NOT NULL DEFAULT 0;
  ALTER TABLE turns ADD COLUMN uncached_input_cost_usd REAL NOT NULL DEFAULT 0;
  ALTER TABLE turns ADD COLUMN cost_status TEXT;
  PRAGMA user_version = 1;
`;
/** The previous build of this branch: lineage, body status, TTL policy and generation status; user_version 2. */
const ADD_PREV_BRANCH = `
  ALTER TABLE turns ADD COLUMN response_id TEXT;
  ALTER TABLE turns ADD COLUMN previous_response_id TEXT;
  ALTER TABLE turns ADD COLUMN request_started_ms INTEGER;
  ALTER TABLE turns ADD COLUMN body_status TEXT;
  ALTER TABLE turns ADD COLUMN cache_ttl_min_ms INTEGER;
  ALTER TABLE turns ADD COLUMN cache_ttl_max_ms INTEGER;
  ALTER TABLE turns ADD COLUMN generation_status TEXT;
  PRAGMA user_version = 2;
`;

const usage = (prompt: number, read: number) =>
  JSON.stringify({ inputTokens: prompt - read, cacheReadTokens: read, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: prompt });
const diag = (kind: string) =>
  JSON.stringify({ kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 });

function insert012(db: DatabaseSync, session: string, i: number, provider: ProviderKind, endpoint: string, body: string): void {
  db.prepare(
    `INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms, healed,
       heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body)
     VALUES (?, ?, ?, ?, ?, 'gpt-5.4', 200, 10, 0, '[]', ?, 0.01, 0, 0, ?, ?, ?)`
  ).run(session, i, 1_766_000_000_000 + i * 1_000, provider, endpoint, usage(1_000, i === 1 ? 0 : 900), i === 1 ? "FIRST_TURN" : "NONE", diag(i === 1 ? "FIRST_TURN" : "NONE"), body);
}

/** A row as the pre-61dd28e writer stored it: old shorthand hash, injected heal key, maybe gzipped body. */
function insertOldWriter(
  db: DatabaseSync,
  session: string,
  i: number,
  body: string,
  opts: { healedKey?: boolean; gz?: boolean; noBody?: boolean; withLineageCols?: boolean } = {}
): void {
  const parsed = JSON.parse(body) as { input?: unknown };
  const fhash = typeof parsed.input === "string" ? oldHash(parsed.input) : null;
  const key = opts.healedKey ? `kvdiff-${session}` : null;
  const plain = opts.noBody || opts.gz ? "" : body;
  const gz = opts.gz && !opts.noBody ? gzipSync(Buffer.from(body, "utf8")) : null;
  db.prepare(
    `INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms, healed,
       heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
       raw_request_body_gz, explicit_key, first_user_hash, system_hash, message_count, cost_status)
     VALUES (?, ?, ?, 'openai', '/v1/responses', 'gpt-5.4', 200, 10, ?, ?, ?, 0.01, 0, 0, ?, ?, ?, ?, ?, ?, NULL, 1, 'priced')`
  ).run(
    session, i, 1_766_000_000_000 + i * 1_000, opts.healedKey ? 1 : 0,
    // Every build that injected the key recorded it among the turn's heal changes.
    JSON.stringify(opts.healedKey ? [`injected stable prompt_cache_key (${key})`] : []),
    usage(1_000, 0), "FIRST_TURN", diag("FIRST_TURN"), plain, gz, key, fhash
  );
}

const shorthand = (text: string) => JSON.stringify({ model: "gpt-5.4", input: text });
const fullHistory = (text: string) =>
  JSON.stringify({ model: "gpt-5.4", input: [{ role: "user", content: text }, { role: "assistant", content: "ok" }, { role: "user", content: "next" }] });

function fingerprintRows(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  const rows = db
    .prepare("SELECT id, explicit_key, first_user_hash, message_count, fp_version, history_hashes FROM turns ORDER BY id")
    .all() as Array<{ id: number; explicit_key: string | null; first_user_hash: string | null; message_count: number; fp_version: number | null; history_hashes: string | null }>;
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
  db.close();
  return { rows, version, indexes };
}

function nextBaseline(store: KvStore, session: string, body: string) {
  return store.findBaselineTurn(session, "openai", extractConversationFingerprint("openai", Buffer.from(body, "utf8")));
}

describe("Migration matrix: every older database opens, migrates, keeps its data and reopens cleanly", () => {
  it("0.1.2: fingerprints and history come from the stored bodies with the current algorithm", () => {
    const dbPath = tmpDb();
    const db = new DatabaseSync(dbPath);
    db.exec(SCHEMA_012);
    db.prepare("INSERT INTO sessions VALUES ('s', 's', NULL, 0, 1)").run();
    insert012(db, "s", 1, "openai", "/v1/responses", shorthand("fix the bug"));
    insert012(db, "s", 2, "openai", "/v1/chat/completions", JSON.stringify({ model: "gpt-5.4", messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }] }));
    db.close();

    for (let open = 0; open < 3; open++) {
      const store = new KvStore(dbPath);
      expect(store.getSessionTurnSummaries("s")).toHaveLength(2);
      const linked = nextBaseline(store, "s", fullHistory("fix the bug"));
      expect(linked?.turnIndex).toBe(1);
      store.close();
      const { rows, version, indexes } = fingerprintRows(dbPath);
      expect(version).toBe(12);
      expect(indexes).toContain("idx_turns_cost_version_pending");
      expect(rows.every((r) => r.fp_version === FINGERPRINT_VERSION)).toBe(true);
      expect(rows[0].first_user_hash).toBe(oldHash({ role: "user", content: "fix the bug" }));
      expect(rows[0].history_hashes).toMatch(/^m1:[0-9a-f]{16}$/);
      expect(rows[1].message_count).toBe(1);
      expect(indexes).toContain("idx_turns_session_first_user_started");
    }
  });

  it("pre-61dd28e build (user_version 1): old shorthand hashes and injected keys are recomputed", () => {
    const dbPath = tmpDb();
    const db = new DatabaseSync(dbPath);
    db.exec(SCHEMA_012 + ADD_PRE_61DD);
    db.prepare("INSERT INTO sessions VALUES ('s', 's', NULL, 1, 1)").run();
    insertOldWriter(db, "s", 1, shorthand("fix the bug"), { healedKey: true });
    insertOldWriter(db, "s", 2, shorthand("other task"), { gz: true });
    db.close();

    const store = new KvStore(dbPath);
    expect(nextBaseline(store, "s", fullHistory("fix the bug"))?.turnIndex).toBe(1);
    expect(nextBaseline(store, "s", fullHistory("other task"))?.turnIndex).toBe(2);
    store.close();
    const { rows } = fingerprintRows(dbPath);
    expect(rows.map((r) => r.explicit_key)).toEqual([null, null]);
    expect(rows[1].first_user_hash).toBe(oldHash({ role: "user", content: "other task" }));
    new KvStore(dbPath).close();
    expect(fingerprintRows(dbPath).rows).toEqual(rows);
  });

  it("previous build of this branch (user_version 2): rows it kept with the old algorithm are recomputed", () => {
    const dbPath = tmpDb();
    const db = new DatabaseSync(dbPath);
    db.exec(SCHEMA_012 + ADD_PRE_61DD + ADD_PREV_BRANCH);
    db.prepare("INSERT INTO sessions VALUES ('s', 's', NULL, 0, 1)").run();
    // The previous build's backfill skipped rows that already had a fingerprint, so this one kept the
    // old shorthand hash even at user_version 2.
    insertOldWriter(db, "s", 1, shorthand("fix the bug"));
    db.close();
    const store = new KvStore(dbPath);
    expect(nextBaseline(store, "s", fullHistory("fix the bug"))?.turnIndex).toBe(1);
    store.close();
    expect(fingerprintRows(dbPath).rows[0].fp_version).toBe(FINGERPRINT_VERSION);
  });

  it("an older build writing into a migrated database: its rows are recomputed on the next open", () => {
    const dbPath = tmpDb();
    new KvStore(dbPath).close();
    const db = new DatabaseSync(dbPath);
    db.prepare("INSERT INTO sessions VALUES ('s', 's', NULL, 1, 1)").run();
    insertOldWriter(db, "s", 1, shorthand("fix the bug"), { healedKey: true });
    // A body-less row (privacy mode): nothing to recompute from, but the injected key still goes.
    insertOldWriter(db, "s", 2, shorthand("secret"), { healedKey: true, noBody: true });
    db.close();
    for (let open = 0; open < 2; open++) {
      const store = new KvStore(dbPath);
      expect(nextBaseline(store, "s", fullHistory("fix the bug"))?.turnIndex).toBe(1);
      store.close();
      const { rows } = fingerprintRows(dbPath);
      expect(rows.map((r) => r.explicit_key)).toEqual([null, null]);
      expect(rows.map((r) => r.fp_version)).toEqual([FINGERPRINT_VERSION, 0]);
      expect(rows[1].history_hashes).toBeNull();
    }
  });

  it("pages through large databases and reprices them without loading every row", () => {
    const dbPath = tmpDb();
    const db = new DatabaseSync(dbPath);
    db.exec(SCHEMA_012);
    db.prepare("INSERT INTO sessions VALUES ('s', 's', NULL, 0, 1)").run();
    db.exec("BEGIN");
    for (let i = 1; i <= 1_300; i++) insert012(db, "s", i, "openai", "/v1/responses", shorthand(`task ${i}`));
    db.exec("COMMIT");
    db.close();
    const store = new KvStore(dbPath);
    expect(store.getSessionSummary("s")!.turnCount).toBe(1_300);
    store.close();
    const { rows } = fingerprintRows(dbPath);
    expect(rows.filter((r) => r.fp_version !== FINGERPRINT_VERSION)).toHaveLength(0);
    const check = new DatabaseSync(dbPath);
    const legacy = check.prepare("SELECT COUNT(*) AS n FROM turns WHERE cost_status IS NULL OR cost_status = 'legacy'").get() as { n: number };
    check.close();
    expect(legacy.n).toBe(0);
  });
});
