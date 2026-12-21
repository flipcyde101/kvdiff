import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/**
 * Neon U05: a possible-predecessor note (predecessorTurnIndex set) sits on a turn compared with its
 * own baseline, and "the comparison above stands". The re-evaluation of an earlier build's rows
 * retired the loss of such a turn when its kind was HISTORY_MUTATED, as if the loss had been charged
 * on the unproven predecessor: a real break against the turn's own baseline became an unmeasured
 * NONE, and the session lost one break. The hit form (kind NONE) already kept its comparison.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const T0 = 1_766_000_000_000;
const base = { messagesBefore: 20, messagesAfter: 1, keptMessages: 0, replacedMessages: 20, keptPrefixTokens: 1_000, rewrittenTokens: 200 };
const prevUsage = { inputTokens: 100, cacheReadTokens: 100_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 100_100 };
const currUsage = { inputTokens: 9_000, cacheReadTokens: 1_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 };
const diag = (kind: string, extra: Record<string, unknown>) =>
  JSON.stringify({ kind, byteOffset: 10, jsonPath: "$.messages[0]", prevSnippet: "", currSnippet: "", summary: "old", wastedUsd: 0.027, wastedTokens: 9_000, wastedMs: 1_200, cacheHitRate: 0.1, prevTurnIndex: 1, ...extra });

/** A database as the previous 0.2 development build (schema 9) left it, turn 2 holding `d`. */
function devDb(kind: string, d: string): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-u05-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.exec("PRAGMA user_version = 9;");
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, request_started_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, body_status, fp_version, cost_version)
    VALUES ('p', ?, ?, NULL, 'anthropic', '/v1/messages', 'claude-sonnet-4-5', 200, 10, 0, '[]', ?, 0.01, ?, ?, ?, ?, '', 'priced', 'complete', 'stored', 1, 1)`);
  insert.run(1, T0, JSON.stringify(prevUsage), 0.99, 0, "FIRST_TURN", JSON.stringify({ kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "first", wastedUsd: null, cacheHitRate: 0.99 }));
  insert.run(2, T0 + 1_000, JSON.stringify(currUsage), 0.1, 0.027, kind, d);
  db.close();
  return path;
}

function open(path: string): KvStore {
  const store = new KvStore(path);
  cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
  return store;
}


describe("U05: a possible-predecessor note keeps its own comparison's break", () => {
  const note = { ...base, confidence: "possible", expected: false, evidenceGaps: ["baseline_not_proven"], recacheUsd: null, predecessorTurnIndex: 5 };

  it("a HISTORY_MUTATED break against the turn's own baseline keeps its loss", () => {
    const store = open(devDb("HISTORY_MUTATED", diag("HISTORY_MUTATED", { compaction: note })));
    const t = store.getSessionTurns("p")[1];
    expect(t.diagnosis.kind).toBe("HISTORY_MUTATED");
    expect(t.diagnosis.wastedTokens).toBe(9_000);
    expect(t.diagnosis.wastedUsd).toBeGreaterThan(0);
    expect(t.diagnosis.compaction).toMatchObject({ predecessorTurnIndex: 5 });
    expect(store.getSessionSummary("p")!.breakCount).toBe(1);
  });

  it("control: the same break charged on an unproven predecessor (no predecessorTurnIndex) is unmeasured", () => {
    const { predecessorTurnIndex: _p, ...compared } = note;
    const store = open(devDb("HISTORY_MUTATED", diag("HISTORY_MUTATED", { compaction: { ...compared, prefixService: "unknown" } })));
    const t = store.getSessionTurns("p")[1];
    expect(t.diagnosis.kind).toBe("NONE");
    expect(t.diagnosis.wastedUsd).toBeNull();
    expect(store.getSessionSummary("p")!.breakCount).toBe(0);
  });
});
