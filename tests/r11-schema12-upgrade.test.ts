import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { extractConversationFingerprint, FINGERPRINT_VERSION } from "../src/diff/thread.js";

/**
 * Schema 12 (round 11): fingerprints changed meaning for some requests (Neon U01: a Responses
 * `conversation` on a request whose injected key was dropped; Neon U14: Gemini's two spellings of
 * the system instruction; Astra B11-03: a blank conversation id). A schema-11 database recomputes
 * them from every stored body. A bodyless row cannot be recomputed and keeps what that build
 * settled (Neon U04), and the cost pass is not re-run: that build's own confirmations, bodyless ones
 * included, stay as recorded.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const INJECTED = JSON.stringify(["injected stable prompt_cache_key (kvdiff-p)"]);
const usage = JSON.stringify({ inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 2_100 });
const responses = (conversation: string) => ({ model: "gpt-5", conversation, input: "hi", prompt_cache_key: "kvdiff-p" });
const fp = (b: unknown) => extractConversationFingerprint("openai", Buffer.from(JSON.stringify(b), "utf8"));

interface Row { turn: number; body: string; key: string | null; history: string | null; kind: string; diag: Record<string, unknown> }

function schema11Db(rows: Row[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-s12-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "s11.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 1, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      explicit_key, history_hashes, cost_status, generation_status, body_status, fp_version, cost_version)
    VALUES ('p', ?, ?, 'openai', '/v1/responses', 'gpt-5', 200, 10, 1, ?, ?, 0.01, 0.9, 0.004, ?, ?, ?, ?, ?, 'priced', 'complete', ?, 7, 1)`);
  for (const r of rows) {
    insert.run(r.turn, r.turn * 1_000, INJECTED, usage, r.kind, JSON.stringify({ byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedTokens: 0, cacheHitRate: 0.9, ...r.diag, kind: r.kind }), r.body, r.key, r.history, r.body ? "stored" : "not_stored");
  }
  db.exec("PRAGMA user_version = 11;");
  db.close();
  return path;
}

function rows(path: string) {
  const store = new KvStore(path);
  store.close();
  const db = new DatabaseSync(path);
  const out = db.prepare("SELECT explicit_key AS key, history_hashes AS history, fp_version AS fp, break_kind AS kind, cost_version AS cv FROM turns ORDER BY turn_index").all();
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  db.close();
  return { version, rows: out };
}

describe("schema 12: a schema-11 database", () => {
  it("recomputes fingerprints from stored bodies and keeps bodyless rows and the cost pass as settled", () => {
    const confirmed = { compaction: { confidence: "confirmed", expected: true, evidenceGaps: [], prefixService: "served", recacheUsd: 0.004 }, wastedUsd: 0.004, prevTurnIndex: 1 };
    const path = schema11Db([
      // Recorded by schema 11 with the injected key dropped, and its conversation with it (U01).
      { turn: 1, body: JSON.stringify(responses("conv_A")), key: null, history: null, kind: "FIRST_TURN", diag: { wastedUsd: 0 } },
      // A bodyless confirmed compaction that build settled: kept as it is.
      { turn: 2, body: "", key: "prompt-cache-key:0123456789abcdef0123456789abcdef", history: "m1:aaaa", kind: "COMPACTED", diag: confirmed },
    ]);
    const { version, rows: out } = rows(path);
    expect(version).toBe(12);
    expect(out).toEqual([
      { key: fp({ model: "gpt-5", conversation: "conv_A", input: "hi" }).explicitKey, history: expect.any(String), fp: FINGERPRINT_VERSION, kind: "FIRST_TURN", cv: 1 },
      { key: "prompt-cache-key:0123456789abcdef0123456789abcdef", history: "m1:aaaa", fp: 7, kind: "COMPACTED", cv: 1 },
    ]);
    expect(out[0]).not.toMatchObject({ key: null });
  });
});
