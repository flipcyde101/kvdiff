import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { promptCacheKeyId } from "../src/diff/thread.js";
import type { TokenUsage } from "../src/types.js";

/**
 * Neon T01, Astra B10-01: a bodyless row's stored key is never trusted by its spelling. A raw client
 * `prompt_cache_key` that an earlier build stored as written is hashed whatever it starts with, so
 * `unproven-key:...` never stays on disk verbatim and never shares the partition kvdiff mints for a
 * row whose heal record cannot show who set its key. Only that minted partition, on the row whose
 * own heal record makes the key's provenance unknown, is kept as it is.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const usage: TokenUsage = { inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 2_100 };

interface Row { turn: number; healed: number; changes: string; key: string | null; fpVersion: number | null }

function devDb(rows: Row[], userVersion: number): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-t01-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      explicit_key, cost_status, generation_status, body_status, fp_version, cost_version)
    VALUES ('p', ?, ?, 'openai', '/v1/chat/completions', 'gpt-5.4', 200, 10, ?, ?, ?, 0.01, 0.5, 0, 'NONE', ?, '', ?, 'priced', 'complete', 'not_stored', ?, 1)`);
  const u = JSON.stringify(usage);
  const diag = JSON.stringify({ kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 });
  for (const r of rows) insert.run(r.turn, r.turn * 1_000, r.healed, r.changes, u, diag, r.key, r.fpVersion);
  db.exec(`PRAGMA user_version = ${userVersion};`);
  db.close();
  return path;
}

function storedKeys(path: string): Array<string | null> {
  const store = new KvStore(path);
  try {
    return (store as unknown as { db: DatabaseSync }).db
      .prepare("SELECT explicit_key FROM turns ORDER BY turn_index")
      .all()
      .map((r) => (r as { explicit_key: string | null }).explicit_key);
  } finally {
    store.close();
  }
}

const rows: Row[] = [
  // Healed with no usable heal record and kvdiff's own spelling: provenance unknown, so a partition of its own.
  { turn: 1, healed: 1, changes: "[]", key: "kvdiff-p", fpVersion: null },
  // Raw client keys an older build stored as written, spelled like the minted partition.
  { turn: 2, healed: 0, changes: "[]", key: "unproven-key:1", fpVersion: null },
  { turn: 3, healed: 0, changes: "[]", key: "unproven-key:acme-corp/alice", fpVersion: null },
  { turn: 17, healed: 0, changes: "[]", key: "unproven-key:customer-private-764", fpVersion: null },
  // A raw client key equal to the partition of its own turn, on a row kvdiff did not heal.
  { turn: 42, healed: 0, changes: "[]", key: "unproven-key:42", fpVersion: null },
];

describe("T01 / B10-01: raw client keys are hashed whatever their spelling", () => {
  for (const userVersion of [8, 10]) {
    it(`user_version ${userVersion}: no raw client key survives, and no client key shares the minted partition`, () => {
      const keys = storedKeys(devDb(rows, userVersion));
      expect(keys).toEqual([
        "unproven-key:1",
        promptCacheKeyId("unproven-key:1"),
        promptCacheKeyId("unproven-key:acme-corp/alice"),
        promptCacheKeyId("unproven-key:customer-private-764"),
        promptCacheKeyId("unproven-key:42"),
      ]);
      expect(keys.join("\n")).not.toContain("acme-corp");
      expect(keys.join("\n")).not.toContain("customer-private");
      // Turn 2 (the client's key) and turn 1 (minted) are separate comparison identities.
      expect(keys[0]).not.toBe(keys[1]);
    });
  }

  it("a 0.2 development build's schema-10 rows: a leaked raw key settled at fp_version 0 is hashed on upgrade", () => {
    // What the build at 21fa96f left on disk: the minted partition and the raw keys it kept verbatim.
    const keys = storedKeys(devDb([
      { turn: 1, healed: 1, changes: "[]", key: "unproven-key:1", fpVersion: 0 },
      { turn: 3, healed: 0, changes: "[]", key: "unproven-key:acme-corp/alice", fpVersion: 0 },
      { turn: 17, healed: 0, changes: "[]", key: "unproven-key:customer-private-764", fpVersion: 0 },
    ], 10));
    expect(keys).toEqual([
      "unproven-key:1",
      promptCacheKeyId("unproven-key:acme-corp/alice"),
      promptCacheKeyId("unproven-key:customer-private-764"),
    ]);
  });

  it("a second open changes nothing", () => {
    const path = devDb(rows, 8);
    const first = storedKeys(path);
    expect(storedKeys(path)).toEqual(first);
  });

  it("the schema-10 upgrade keeps the keys that build had already settled on bodyless rows", () => {
    const keys = storedKeys(devDb([
      { turn: 1, healed: 1, changes: "[]", key: "unproven-key:1", fpVersion: 0 },
      { turn: 2, healed: 0, changes: "[]", key: promptCacheKeyId("client-raw"), fpVersion: 0 },
      { turn: 3, healed: 0, changes: "[]", key: null, fpVersion: 0 },
    ], 10));
    expect(keys).toEqual(["unproven-key:1", promptCacheKeyId("client-raw"), null]);
  });
});
