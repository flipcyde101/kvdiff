import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/**
 * R01 and H5 (third review): repricing must never bring back excerpts pruning removed, and a
 * migration followed by a prune must leave no prompt excerpt cut from a pruned body.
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

/** A 0.1.2 database: turn 2's excerpts were cut from turn 1's body, and it did not record its baseline. */
function db012(prevTurnIndex: "absent" | "null"): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r3-excerpts-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "v012.db");
  const db = new DatabaseSync(path);
  db.exec(SCHEMA_012);
  db.prepare("INSERT INTO sessions VALUES ('s', 's', NULL, 0, 1)").run();
  const insert = db.prepare(
    "INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms, healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body) VALUES ('s', ?, ?, 'anthropic', '/v1/messages', 'claude-sonnet-4-5', 200, 10, 0, '[]', ?, 0.01, 0.9, ?, ?, ?, ?)"
  );
  const first = { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 };
  const miss: Record<string, unknown> = {
    kind: "HISTORY_MUTATED",
    byteOffset: 40,
    jsonPath: "messages[1].content",
    prevSnippet: "SECRET-FROM-TURN-1",
    currSnippet: "SECRET-FROM-TURN-2",
    summary: "",
    wastedUsd: 0.01,
    wastedTokens: 1_000,
    cacheHitRate: 0.9,
  };
  if (prevTurnIndex === "null") miss.prevTurnIndex = null;
  insert.run(1, 1_766_000_000_000, usage, 0, "FIRST_TURN", JSON.stringify(first), body(1));
  insert.run(2, 1_766_000_001_000, usage, 0.01, "HISTORY_MUTATED", JSON.stringify(miss), body(2));
  // A later turn, so the session has more than the two turns involved.
  insert.run(3, 1_766_000_002_000, usage, 0, "NONE", JSON.stringify({ ...first, kind: "NONE" }), body(3));
  db.close();
  return path;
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

describe("H5: migration then prune leaves no excerpt from a pruned body", () => {
  for (const variant of ["absent", "null"] as const) {
    it(`a diagnosis whose baseline reference is ${variant === "absent" ? "missing" : "an explicit JSON null"}`, () => {
      const path = db012(variant);
      // Every body still exists, so the first open keeps the excerpts.
      new KvStore(path).close();
      expect(excerpts(path)).toEqual(["SECRET-FROM-TURN-1", "SECRET-FROM-TURN-2"]);

      const store = new KvStore(path);
      cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
      const preview = store.pruneBodies({ keepPerSession: 0, cutoffMs: 1_766_000_000_500, dryRun: true });
      expect(preview.excerptsCleared).toBe(1);
      const result = store.pruneBodies({ keepPerSession: 0, cutoffMs: 1_766_000_000_500 });
      expect(result.excerptTurns).toEqual([{ sessionId: "s", turnIndexes: [2] }]);
      store.close();
      expect(excerpts(path)).toEqual([]);
      for (let open = 0; open < 2; open++) {
        new KvStore(path).close();
        expect(excerpts(path)).toEqual([]);
      }
    });
  }

  it("a reopen after an older build pruned the body clears the unverified excerpts", () => {
    const path = db012("absent");
    new KvStore(path).close();
    // An older build (or a manual cleanup) empties turn 1's body without touching diagnoses.
    const db = new DatabaseSync(path);
    db.exec("UPDATE turns SET raw_request_body = '', raw_request_body_gz = NULL WHERE turn_index = 1");
    db.close();
    new KvStore(path).close();
    expect(excerpts(path)).toEqual([]);
  });
});

describe("R01: repricing never restores excerpts a prune removed", () => {
  it("holds the write lock from selecting a page until it is written, and sets only the price fields", () => {
    const path = db012("absent");
    const attempts: string[] = [];
    const store = new KvStore(path, {
      migrationHook: () => {
        // A concurrent prune on another connection cannot interleave with the page being repriced.
        const other = new DatabaseSync(path);
        try {
          other.exec("PRAGMA busy_timeout = 0");
          other.exec("UPDATE turns SET diagnosis_json = json_set(diagnosis_json, '$.prevSnippet', '') WHERE turn_index = 2");
          attempts.push("written");
        } catch (err) {
          attempts.push((err as Error).message);
        } finally {
          other.close();
        }
      },
    });
    store.close();
    expect(attempts.length).toBeGreaterThan(0);
    expect(attempts.every((m) => /locked|busy/i.test(m))).toBe(true);

    // After pruning, a forced re-evaluation of the costs (as an older build's rows would get) keeps the excerpts gone.
    const pruner = new KvStore(path);
    pruner.pruneBodies({ keepPerSession: 0, cutoffMs: 1_766_000_000_500 });
    pruner.close();
    const db = new DatabaseSync(path);
    db.exec("UPDATE turns SET cost_version = NULL");
    db.close();
    new KvStore(path).close();
    expect(excerpts(path)).toEqual([]);
  });
});

describe("R07: unreadable stored JSON does not stop the database from opening", () => {
  for (const [label, bad] of [["malformed JSON", "{not json"], ["JSON null", "null"], ["a JSON array", "[1,2]"]] as const) {
    it(`a body-less 0.1.2 row whose diagnosis is ${label}`, () => {
      const path = db012("absent");
      const db = new DatabaseSync(path);
      db.prepare("INSERT INTO sessions VALUES ('other', 'other', NULL, 0, 2)").run();
      db.prepare("UPDATE turns SET diagnosis_json = ?, raw_request_body = '' WHERE turn_index = 2").run(bad);
      db.prepare("UPDATE turns SET usage_json = ? WHERE turn_index = 3").run(bad);
      db.close();
      for (let open = 0; open < 2; open++) {
        const store = new KvStore(path);
        cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
        const turns = store.getSessionTurnSummaries("s");
        expect(turns).toHaveLength(3);
        expect(turns[1].diagnosis.kind).toBe("UNKNOWN");
        expect(turns[1].diagnosis.wastedUsd).toBeNull();
        expect(turns[2].costStatus).toBe("unmeasured");
        const s = store.getSessionSummary("s")!;
        expect(s.turnCount).toBe(3);
        expect(s.totalWastedUsd).toBeNull();
        expect(store.getSessionSummary("other")).not.toBeNull();
        store.close();
      }
    });
  }
});
