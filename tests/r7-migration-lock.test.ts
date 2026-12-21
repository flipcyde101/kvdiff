import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import { FINGERPRINT_VERSION } from "../src/diff/thread.js";

/**
 * Seventh review, N13: the open-time migration read the table's columns and added the missing ones
 * with no write lock, so a second process opening the same 0.1.x database at the same moment
 * failed with "duplicate column name", and one arriving mid-migration reset the rows the first had
 * already settled. The schema change, the once-per-database steps and the version are now one
 * write transaction; the passes after it only pick up rows still marked pending.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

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

function db012(turns: number): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r7-lock-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "kv.db");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA_012);
  db.prepare("INSERT INTO sessions VALUES ('s', 's', NULL, 0, 1)").run();
  const insert = db.prepare(
    `INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms, healed,
       heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body)
     VALUES ('s', ?, ?, 'anthropic', '/v1/messages', 'claude-sonnet-4-5', 200, 10, 0, '[]', ?, 0.01, ?, 0, ?, ?, ?)`
  );
  const filler = "context ".repeat(400);
  const messages: unknown[] = [];
  db.exec("BEGIN");
  for (let i = 1; i <= turns; i++) {
    messages.push({ role: i % 2 === 1 ? "user" : "assistant", content: `step ${i} ${filler}` });
    const body = JSON.stringify({ model: "claude-sonnet-4-5", system: "You are a coding agent.", messages: messages.slice(-12) });
    const read = i === 1 ? 0 : 9_000;
    const kind = i === 1 ? "FIRST_TURN" : "NONE";
    insert.run(
      i,
      1_766_000_000_000 + i * 1_000,
      JSON.stringify({ inputTokens: 10_000 - read, cacheReadTokens: read, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: 10_000 }),
      read / 10_000,
      kind,
      JSON.stringify({ kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: read / 10_000 }),
      body
    );
  }
  db.exec("COMMIT");
  db.close();
  return path;
}

function state(path: string) {
  const db = new DatabaseSync(path);
  try {
    return {
      version: (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      columns: (db.prepare("PRAGMA table_info(turns)").all() as Array<{ name: string }>).map((c) => c.name),
      pending: (db.prepare("SELECT COUNT(*) AS n FROM turns WHERE fp_version IS NULL OR cost_version IS NULL").get() as { n: number }).n,
      fpVersions: (db.prepare("SELECT DISTINCT fp_version AS v FROM turns").all() as Array<{ v: number | null }>).map((r) => r.v),
      rows: (db.prepare("SELECT COUNT(*) AS n FROM turns").get() as { n: number }).n,
    };
  } finally {
    db.close();
  }
}

describe("N13: the schema migration is one write transaction", () => {
  it("holds the write lock from reading the columns until the version is set, and commits them together", () => {
    const path = db012(3);
    const seen: Array<{ stage: string; version: number; hasFpVersion: boolean; write: string }> = [];
    const store = new KvStore(path, {
      migrationHook: (stage) => {
        // What another process sees, and whether it could write, at this point of the migration.
        const other = new DatabaseSync(path);
        try {
          other.exec("PRAGMA busy_timeout = 0");
          const version = (other.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
          const hasFpVersion = (other.prepare("PRAGMA table_info(turns)").all() as Array<{ name: string }>).some((c) => c.name === "fp_version");
          let write = "written";
          try {
            other.exec("BEGIN IMMEDIATE; ROLLBACK;");
          } catch (err) {
            write = (err as Error).message;
          }
          seen.push({ stage, version, hasFpVersion, write });
        } finally {
          other.close();
        }
      },
    });
    store.close();

    const schema = seen.filter((s) => s.stage === "schema");
    expect(schema).toHaveLength(1);
    // Inside the migration's lock: nothing of it is visible yet, and nobody else can write.
    expect(schema[0]).toMatchObject({ version: 0, hasFpVersion: false });
    expect(schema[0].write).toMatch(/locked|busy/i);
    // By the time rows are re-evaluated the schema and the version are committed, so a process
    // opening the database now finds the current version and resets nothing.
    const pages = seen.filter((s) => s.stage === "reprice-page");
    expect(pages.length).toBeGreaterThan(0);
    for (const p of pages) expect(p).toMatchObject({ version: 11, hasFpVersion: true });

    const after = state(path);
    expect(after).toMatchObject({ version: 11, pending: 0, rows: 3, fpVersions: [FINGERPRINT_VERSION] });
  });

  it("a failure inside the schema step leaves the 0.1.x database exactly as it was", () => {
    const path = db012(3);
    const before = state012(path);
    expect(
      () =>
        new KvStore(path, {
          migrationHook: (stage) => {
            if (stage === "schema") throw new Error("interrupted");
          },
        })
    ).toThrow("interrupted");
    expect(state012(path)).toEqual(before);
    // The next open migrates it normally.
    new KvStore(path).close();
    expect(state(path)).toMatchObject({ version: 11, pending: 0, rows: 3 });
  });

  it("an interruption after the schema step is finished by the next open, without a second reset", () => {
    const path = db012(600);
    let pages = 0;
    expect(
      () =>
        new KvStore(path, {
          migrationHook: (stage) => {
            if (stage === "reprice-page" && ++pages === 2) throw new Error("killed");
          },
        })
    ).toThrow("killed");
    const mid = state(path);
    expect(mid.version).toBe(11);
    expect(mid.pending).toBeGreaterThan(0);
    expect(mid.pending).toBeLessThan(600);

    const stages: string[] = [];
    new KvStore(path, { migrationHook: (stage) => void stages.push(stage) }).close();
    expect(state(path)).toMatchObject({ version: 11, pending: 0, rows: 600, fpVersions: [FINGERPRINT_VERSION] });
    // Only the rows the first open left pending were re-evaluated: 344 of them, in two pages (and the empty last one).
    expect(stages.filter((s) => s === "reprice-page")).toHaveLength(3);
  });
});

function state012(path: string) {
  const db = new DatabaseSync(path);
  try {
    return {
      version: (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      columns: (db.prepare("PRAGMA table_info(turns)").all() as Array<{ name: string }>).map((c) => c.name),
      indexes: (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name),
      rows: db.prepare("SELECT id, break_kind, diagnosis_json, usage_json FROM turns ORDER BY id").all(),
    };
  } finally {
    db.close();
  }
}

describe("N13: several processes opening one 0.1.x database at once", () => {
  const cliPath = resolve(process.cwd(), "dist", "cli.js");

  function openWithCli(path: string, home: string): Promise<{ code: number | null; stderr: string; stdout: string }> {
    return new Promise((done) => {
      const child = spawn(process.execPath, [cliPath, "sessions", "--json", "--db", path], {
        env: { ...process.env, KVDIFF_HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += String(c)));
      child.stderr.on("data", (c) => (stderr += String(c)));
      child.on("close", (code) => done({ code, stderr, stdout }));
    });
  }

  it("every process opens it, and the database ends fully migrated", async () => {
    const path = db012(1_500);
    const home = mkdtempSync(join(tmpdir(), "kvdiff-r7-home-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const results = await Promise.all(Array.from({ length: 6 }, () => openWithCli(path, home)));
    for (const r of results) {
      expect(r.stderr).not.toMatch(/duplicate column|database is locked|SQLITE_BUSY/i);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toBeTruthy();
    }
    expect(state(path)).toMatchObject({ version: 11, pending: 0, rows: 1_500, fpVersions: [FINGERPRINT_VERSION] });
  }, 120_000);
});
