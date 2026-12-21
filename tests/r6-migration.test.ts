import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/**
 * Sixth review, M15, S04, F04: historical re-evaluation keeps a synthesized total's provenance,
 * uses one measurement rule for loss and hit rate, and never takes a later-started request as a
 * legacy compaction's baseline.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const T0 = 1_766_000_000_000;
const diag = (kind: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, cacheHitRate: 0.5, ...extra });
const full = { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 };

interface Row {
  usage?: unknown;
  kind?: string;
  diagnosis?: string;
  generation?: string | null;
  status?: number;
  hitRate?: number;
  started?: number;
  ts?: number;
}

/** A 0.1.x-shaped database (user_version 0, no versions): every row is re-evaluated on open. */
function legacyDb(rows: Row[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r6-migr-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "old.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.exec("PRAGMA user_version = 0;");
  db.prepare("INSERT INTO sessions VALUES ('p', 'old', NULL, 0, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, request_started_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, body_status)
    VALUES ('p', ?, ?, ?, 'anthropic', '/v1/x', 'claude-sonnet-4-5', ?, 10, 0, '[]', ?, 0.01, ?, 0, ?, ?, '', 'priced', ?, 'stored')`);
  rows.forEach((r, i) => {
    insert.run(
      i + 1,
      r.ts ?? T0 + i * 1_000,
      r.started ?? null,
      r.status ?? 200,
      JSON.stringify(r.usage ?? full),
      r.hitRate ?? 0.5,
      r.kind ?? "NONE",
      r.diagnosis ?? diag(r.kind ?? "NONE"),
      r.generation ?? null
    );
  });
  db.close();
  return path;
}

function open(path: string): KvStore {
  const store = new KvStore(path);
  cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
  return store;
}

function sql(path: string, q: string): void {
  const db = new DatabaseSync(path);
  db.exec(q);
  db.close();
}

describe("M15: a synthesized prompt total keeps its provenance", () => {
  it("re-evaluated again later (cost_version reset), the rebuilt total is still not a priced measurement", () => {
    const path = legacyDb([{ usage: { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50 } }]);
    open(path).close();
    // A later schema reset re-evaluates every row, the persisted total included.
    sql(path, "UPDATE turns SET cost_version = NULL;");
    const store = open(path);
    const [t] = store.getSessionTurnSummaries("p");
    expect(t.usage.totalPromptTokens).toBe(10_000);
    expect(t.costStatus).toBe("legacy");
    expect(t.costUsd).toBeNull();
  });
});

describe("S04: one measurement rule for the loss and the hit rate", () => {
  it("a failed generation with complete-looking counters gets no rate", () => {
    const store = open(legacyDb([{ status: 500, generation: "provider_error", hitRate: 0.9 }]));
    const [t] = store.getSessionTurnSummaries("p");
    expect(t.diagnosis.wastedUsd).toBeNull();
    expect(t.diagnosis.cacheHitRate).toBeNull();
  });

  it("a USAGE_UNAVAILABLE diagnosis with complete-looking counters gets no rate", () => {
    const store = open(legacyDb([{ kind: "USAGE_UNAVAILABLE", diagnosis: diag("USAGE_UNAVAILABLE", { cacheHitRate: null, wastedUsd: null }), hitRate: 0 }]));
    const [t] = store.getSessionTurnSummaries("p");
    expect(t.diagnosis.cacheHitRate).toBeNull();
  });

  it("a complete measurement gets its rate", () => {
    const store = open(legacyDb([{}]));
    expect(store.getSessionTurnSummaries("p")[0].diagnosis.cacheHitRate).toBeCloseTo(0.9, 10);
  });
});

describe("F04: a legacy compaction's baseline must not have started later", () => {
  const compacted = (prevTurnIndex: number) =>
    diag("COMPACTED", {
      prevTurnIndex,
      wastedTokens: 9_000,
      compaction: { messagesBefore: 12, messagesAfter: 2, keptMessages: 0, replacedMessages: 12, keptPrefixTokens: 1_000, rewrittenTokens: 9_000, recacheUsd: 0.01, expected: true },
    });
  const curr = { inputTokens: 9_000, cacheReadTokens: 1_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 };

  it("turn #1 started after turn #2: no rebuilt loss", () => {
    const store = open(legacyDb([
      { started: T0 + 2_000, ts: T0 + 2_100 },
      { started: T0 + 1_000, ts: T0 + 3_000, kind: "COMPACTED", diagnosis: compacted(1), usage: curr },
    ]));
    const [, t] = store.getSessionTurnSummaries("p");
    expect(t.diagnosis.kind).toBe("HISTORY_MUTATED");
    expect(t.diagnosis.wastedTokens ?? null).toBeNull();
    expect(t.diagnosis.wastedUsd).toBeNull();
  });

  it("equal starts and earlier starts still rebuild the loss", () => {
    for (const started of [T0 + 1_000, T0 + 500]) {
      const store = open(legacyDb([
        { started, ts: T0 + 2_100 },
        { started: T0 + 1_000, ts: T0 + 3_000, kind: "COMPACTED", diagnosis: compacted(1), usage: curr },
      ]));
      const [, t] = store.getSessionTurnSummaries("p");
      expect(t.diagnosis.wastedTokens).toBe(9_000);
    }
  });
});
