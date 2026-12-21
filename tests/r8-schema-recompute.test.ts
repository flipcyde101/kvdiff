import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/**
 * Eighth review, Neon R10 (store part) on existing databases: a first turn an earlier build recorded
 * as not compared (baselineUnreliable) kept a measured $0 loss. The schema version moves to 9, so a
 * database the 0.2 development builds left at 8 is re-evaluated once, and the loss becomes unknown.
 */
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe("R10: an uncompared first turn stored at $0 by an earlier build", () => {
  it("is re-evaluated to an unknown loss, once", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-r8-schema-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "dev.db");
    new KvStore(path).close();
    const db = new DatabaseSync(path);
    db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
    const usage = JSON.stringify({ inputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 9_000, outputTokens: 50, totalPromptTokens: 10_000 });
    const diag = (unreliable: boolean) =>
      JSON.stringify({
        kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s",
        wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0, ...(unreliable ? { baselineUnreliable: true } : {}),
      });
    const insert = db.prepare(`
      INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms,
        healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
        cost_status, generation_status, body_status, fp_version, cost_version)
      VALUES ('p', ?, ?, 'anthropic', '/v1/messages', 'claude-sonnet-4-5', 200, 10, 0, '[]', ?, 0.01, 0, 0, 'FIRST_TURN', ?, '', 'priced', 'complete', 'not_stored', 0, 1)`);
    insert.run(1, 1_000, usage, diag(false));
    insert.run(2, 2_000, usage, diag(true));
    db.exec("PRAGMA user_version = 8;");
    db.close();

    const store = new KvStore(path);
    cleanups.push(() => {
      try {
        store.close();
      } catch {
        // closed below
      }
    });
    const turns = store.getSessionTurns("p");
    expect(turns.map((t) => t.diagnosis.wastedUsd)).toEqual([0, null]);
    const s = store.getSessionSummary("p")!;
    expect(s.wasteUnknownTurnCount).toBe(1);
    expect(store.getLiveSessionSummary("p")).toEqual(s);
    const version = (store as unknown as { db: DatabaseSync }).db.prepare("PRAGMA user_version").get() as { user_version: number };
    expect(version.user_version).toBe(10);
    store.close();
    const again = new KvStore(path);
    cleanups.push(() => again.close());
    expect(again.getSessionTurns("p").map((t) => t.diagnosis.wastedUsd)).toEqual([0, null]);
  });
});
