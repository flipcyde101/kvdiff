import { describe, it, expect, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/**
 * Turns saved by kvdiff 0.1.x have usage and a model but were priced by an older, unverified rate
 * table, so 0.2 showed them as "legacy" with no cost. On open they are repriced with the current
 * dated table whenever the model and usage counters allow it.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

/** A database with the kvdiff 0.1.2 schema (no cost components, no cost status) and 0.1.x-shaped rows. */
function legacyDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-reprice-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "v012.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, label TEXT NOT NULL, command TEXT, healed INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL);
    CREATE TABLE turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL,
      timestamp_ms INTEGER NOT NULL, provider TEXT NOT NULL, endpoint TEXT NOT NULL, model TEXT NOT NULL,
      status_code INTEGER NOT NULL, latency_ms INTEGER NOT NULL, healed INTEGER NOT NULL DEFAULT 0,
      heal_changes_json TEXT NOT NULL, usage_json TEXT NOT NULL, cost_usd REAL NOT NULL,
      cache_hit_rate REAL NOT NULL, wasted_usd REAL NOT NULL, break_kind TEXT NOT NULL,
      diagnosis_json TEXT NOT NULL, raw_request_body TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO sessions VALUES ('old', 'v0.1.2 run', NULL, 0, 1)").run();
  const insert = db.prepare(
    "INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms, healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body) VALUES ('old', ?, ?, ?, '/v1/x', ?, 200, 10, 0, '[]', ?, ?, 0.5, ?, ?, ?, '')"
  );
  const diag = (kind: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0.5, ...extra });
  const usage = (u: Record<string, unknown>) => JSON.stringify(u);
  const full = { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 };
  const t = 1_766_000_000_000;

  // 1. Priced model, warm-up.
  insert.run(1, t, "anthropic", "claude-sonnet-4-5", usage({ ...full, cacheReadTokens: 0, cacheWriteTokens: 9_000 }), 0.9, 0, "FIRST_TURN", diag("FIRST_TURN"));
  // 2. Priced model, a miss with the 0.1.x wasted figure from the old table.
  insert.run(2, t + 1, "anthropic", "claude-sonnet-4-5", usage(full), 0.9, 0.5, "HISTORY_MUTATED", diag("HISTORY_MUTATED", { wastedUsd: 0.5, wastedTokens: 1_000 }));
  // 3. Model the current table does not price.
  insert.run(3, t + 2, "openai", "mystery-model-9", usage(full), 0.9, 0, "NONE", diag("NONE"));
  // 4. Usage that was never measured.
  insert.run(4, t + 3, "openai", "gpt-5.4", usage({ ...full, usageAvailable: false }), 0, 0, "USAGE_UNAVAILABLE", diag("USAGE_UNAVAILABLE", { cacheHitRate: null }));
  // 5. Usage JSON without the counters: cannot be repriced, stays legacy.
  insert.run(5, t + 4, "anthropic", "claude-sonnet-4-5", usage({ note: "corrupt" }), 0.9, 0, "NONE", diag("NONE"));
  // 6. A 0.1.0-style break without wastedTokens: the dollar loss cannot be rebuilt, so it is unknown.
  insert.run(6, t + 5, "openai", "gpt-5.4", usage(full), 0.9, 0.3, "TOOL_MUTATED", diag("TOOL_MUTATED", { wastedUsd: 0.3 }));
  // 7. Local inference (already a real $0).
  insert.run(7, t + 6, "local-openai", "qwen3.5-9b", usage(full), 0, 0, "NONE", diag("NONE"));
  db.close();
  return dbPath;
}

describe("legacy repricing on open", () => {
  it("reprices 0.1.x rows with the current dated table and sets the right cost status", () => {
    const store = new KvStore(legacyDb());
    cleanups.push(() => store.close());
    const turns = store.getSessionTurnSummaries("old");
    expect(turns.map((x) => x.costStatus)).toEqual(["priced", "priced", "unpriced", "unmeasured", "legacy", "priced", "local"]);

    // claude-sonnet-4-5: $3 input, $3.75 5m write, $0.30 read, $15 output (per 1M).
    expect(turns[0].costUsd).toBeCloseTo((1_000 * 3 + 9_000 * 3.75 + 50 * 15) / 1e6, 12);
    expect(turns[1].costUsd).toBeCloseTo((1_000 * 3 + 9_000 * 0.3 + 50 * 15) / 1e6, 12);
    // The 0.1.x $0.50 loss is replaced by the current rate: 1,000 re-read tokens at $3 - $0.30.
    expect(turns[1].diagnosis.wastedUsd).toBeCloseTo((1_000 * 2.7) / 1e6, 12);
    expect(turns[2].costUsd).toBeNull();
    expect(turns[3].costUsd).toBeNull();
    expect(turns[4].costUsd).toBeNull();
    // gpt-5.4: $2.50 input, $0.25 cached, $15 output.
    expect(turns[5].costUsd).toBeCloseTo((1_000 * 2.5 + 9_000 * 0.25 + 50 * 15) / 1e6, 12);
    expect(turns[5].diagnosis.wastedUsd).toBeNull();
    expect(turns[6].costUsd).toBe(0);

    const s = store.getSessionSummary("old")!;
    expect(s.unpricedByReason).toEqual({ unpriced: 1, unmeasured: 1, legacy: 1 });
    expect(s.pricedTurnCount).toBe(4);
    expect(s.cacheReadCostUsd).toBeCloseTo((9_000 * 0.3 + 9_000 * 0.25) / 1e6, 12);
    expect(s.knownWastedUsd).toBeCloseTo((1_000 * 2.7) / 1e6, 12);
    // The 0.1.0-style break lost an unknown amount, so the session total is not stated.
    expect(s.totalWastedUsd).toBeNull();
  });

  it("is idempotent across reopenings", () => {
    const path = legacyDb();
    const first = new KvStore(path);
    const before = first.getSessionTurnSummaries("old");
    first.close();
    const again = new KvStore(path);
    cleanups.push(() => again.close());
    expect(again.getSessionTurnSummaries("old")).toEqual(before);
  });
});
