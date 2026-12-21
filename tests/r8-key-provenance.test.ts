import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { extractConversationFingerprint, promptCacheKeyId } from "../src/diff/thread.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Eighth review: Astra B8-03 and Neon R21. Whether a key was injected by kvdiff, or hashed by an
 * earlier build, is not read from its spelling:
 * - a client's own `prompt_cache_key: "kvdiff-<session>"` on a turn kvdiff did not heal is the
 *   client's key, and partitions like any other;
 * - a bodyless row of a development build whose key is spelled like a hash cannot show whether it
 *   was hashed, so the key is dropped; a raw key is hashed;
 * - the bodyless pass clears the row's stale history hashes, and only claims rows still pending.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const usage: TokenUsage = { inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 2_100 };
let clock = 1_767_600_000_000;
const fp = (body: unknown) => extractConversationFingerprint("openai", Buffer.from(JSON.stringify(body), "utf8"));
function record(store: KvStore, body: unknown, healed = false, healChanges: string[] = []): TurnRecord {
  const raw = JSON.stringify(body);
  clock += 15_000;
  const at = clock;
  return store.recordTurnAtomic("s", "openai", fp(body), (_prev, turnIndex): NewTurn => ({
    sessionId: "s", turnIndex, timestampMs: at + 200, requestStartedMs: at, provider: "openai", endpoint: "/v1/chat/completions",
    model: "gpt-5.4", statusCode: 200, latencyMs: 200, healed, healChanges, usage,
    diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0 },
    rawRequestBody: raw,
  }), { requestStartedMs: at });
}
function newStore(path = ":memory:"): KvStore {
  const store = new KvStore(path);
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      // closed by the test
    }
  });
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}
const keys = (store: KvStore) =>
  ((store as unknown as { db: DatabaseSync }).db.prepare("SELECT explicit_key FROM turns ORDER BY id").all() as Array<{ explicit_key: string | null }>).map((r) => r.explicit_key);
const chat = (msgs: unknown[], key?: string) => ({ model: "gpt-5.4", ...(key ? { prompt_cache_key: key } : {}), messages: [{ role: "system", content: "sys" }, ...msgs] });

describe("B8-03 A: a client key spelled like kvdiff's own is the client's", () => {
  it("not healed: the key is stored and partitions the comparison", () => {
    const store = newStore();
    const a = record(store, chat([{ role: "user", content: "one" }], "kvdiff-s"));
    expect(keys(store)).toEqual([promptCacheKeyId("kvdiff-s")]);
    const next = [{ role: "user", content: "one" }, { role: "assistant", content: "ok" }, { role: "user", content: "two" }];
    // The same client key finds it; a request without a key does not share its partition.
    expect(store.findBaselineTurn("s", "openai", fp(chat(next, "kvdiff-s")))?.turnIndex).toBe(a.turnIndex);
    expect(store.findBaselineTurn("s", "openai", fp(chat(next)))).toBeNull();
  });

  it("injected by --heal-cache-key: never stored", () => {
    const store = newStore();
    record(store, chat([{ role: "user", content: "one" }], "kvdiff-s"), true, ["injected stable prompt_cache_key (kvdiff-s)"]);
    expect(keys(store)).toEqual([null]);
  });

  it("healed for another reason, the client's key kept", () => {
    const store = newStore();
    record(store, chat([{ role: "user", content: "one" }], "kvdiff-s"), true, ["reordered 2 tool definitions by name"]);
    expect(keys(store)).toEqual([promptCacheKeyId("kvdiff-s")]);
  });
});

describe("B8-03 B, R21: a development build's bodyless keys", () => {
  it("a hash-spelled key is dropped, a raw key hashed, and the stale history hashes cleared", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-r8-key-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "dev.db");
    new KvStore(path).close();
    const db = new DatabaseSync(path);
    db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
    const insert = db.prepare(`
      INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms,
        healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
        explicit_key, cost_status, generation_status, body_status, fp_version, cost_version, history_hashes)
      VALUES ('p', ?, ?, 'openai', '/v1/chat/completions', 'gpt-5.4', 200, 10, ?, '[]', ?, 0.01, 0.5, 0, 'NONE', ?, '', ?, 'priced', 'complete', 'not_stored', 3, 1, ?)`);
    const u = JSON.stringify(usage);
    const diag = JSON.stringify({ kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 });
    const literal = "prompt-cache-key:" + "a".repeat(32);
    insert.run(1, 1_000, 0, u, diag, literal, "v1:stale");
    insert.run(2, 2_000, 0, u, diag, "anthropic-session:" + "b".repeat(32), "v1:stale");
    insert.run(3, 3_000, 0, u, diag, "client-raw", "v1:stale");
    insert.run(4, 4_000, 0, u, diag, "kvdiff-p", null);
    db.exec("PRAGMA user_version = 6;");
    db.close();
    const store = new KvStore(path);
    cleanups.push(() => store.close());
    const rows = (store as unknown as { db: DatabaseSync }).db
      .prepare("SELECT explicit_key, history_hashes, fp_version FROM turns ORDER BY turn_index")
      .all() as Array<{ explicit_key: string | null; history_hashes: string | null; fp_version: number | null }>;
    // Not healed, so "kvdiff-p" is the client's own key.
    expect(rows.map((r) => r.explicit_key)).toEqual([null, null, promptCacheKeyId("client-raw"), promptCacheKeyId("kvdiff-p")]);
    expect(rows.map((r) => r.history_hashes)).toEqual([null, null, null, null]);
    expect(rows.map((r) => r.fp_version)).toEqual([0, 0, 0, 0]);
  });
});

describe("Astra B8-03 (ninth round), Neon S12: missing heal provenance is unknown, never injected", () => {
  function devDb(rows: Array<{ healed: number; changes: string; key: string | null; body: string }>): string {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-b803-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "dev.db");
    new KvStore(path).close();
    const db = new DatabaseSync(path);
    db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
    const insert = db.prepare(`
      INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms,
        healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
        explicit_key, cost_status, generation_status, body_status, fp_version, cost_version)
      VALUES ('p', ?, ?, 'openai', '/v1/chat/completions', 'gpt-5.4', 200, 10, ?, ?, ?, 0.01, 0.5, 0, 'NONE', ?, ?, ?, 'priced', 'complete', ?, 3, 1)`);
    const u = JSON.stringify(usage);
    const diag = JSON.stringify({ kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 });
    rows.forEach((r, i) => insert.run(i + 1, (i + 1) * 1_000, r.healed, r.changes, u, diag, r.body, r.key, r.body ? "stored" : "not_stored"));
    db.exec("PRAGMA user_version = 8;");
    db.close();
    return path;
  }
  const rowKeys = (path: string) => {
    const store = new KvStore(path);
    cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
    return (store as unknown as { db: DatabaseSync }).db.prepare("SELECT explicit_key FROM turns ORDER BY turn_index").all().map((r) => (r as { explicit_key: string | null }).explicit_key);
  };
  const withKey = JSON.stringify(chat([{ role: "user", content: "one" }], "kvdiff-p"));

  it("a healed row without a usable heal record keeps kvdiff's spelling out of every partition", () => {
    const keys = rowKeys(devDb([
      { healed: 1, changes: "[]", key: promptCacheKeyId("kvdiff-p"), body: withKey },
      { healed: 1, changes: "not json", key: "kvdiff-p", body: "" },
    ]));
    // Neither unkeyed (null) nor the client's key: each row is its own partition.
    expect(keys[0]).not.toBeNull();
    expect(keys[1]).not.toBeNull();
    expect(keys[0]).not.toBe(promptCacheKeyId("kvdiff-p"));
    expect(keys[1]).not.toBe(promptCacheKeyId("kvdiff-p"));
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("a healed bodyless row with a recorded change keeps the client's key (the schema step no longer wipes it)", () => {
    const keys = rowKeys(devDb([{ healed: 1, changes: JSON.stringify(["reordered 2 tool definitions by name"]), key: "kvdiff-p", body: "" }]));
    expect(keys).toEqual([promptCacheKeyId("kvdiff-p")]);
  });

  it("a recorded injection is still dropped, with and without a body", () => {
    const note = JSON.stringify(["injected stable prompt_cache_key (kvdiff-p)"]);
    const keys = rowKeys(devDb([
      { healed: 1, changes: note, key: promptCacheKeyId("kvdiff-p"), body: withKey },
      { healed: 1, changes: note, key: "kvdiff-p", body: "" },
    ]));
    expect(keys).toEqual([null, null]);
  });

  it("an unknown provenance keeps any other key, which only injection could not have set", () => {
    const keys = rowKeys(devDb([{ healed: 1, changes: "[]", key: "client-raw", body: "" }]));
    expect(keys).toEqual([promptCacheKeyId("client-raw")]);
  });

  it("a blank stored key is no key", () => {
    const keys = rowKeys(devDb([{ healed: 0, changes: "[]", key: "   ", body: "" }, { healed: 0, changes: "[]", key: "", body: "" }]));
    expect(keys).toEqual([null, null]);
  });

  it("a second open changes nothing", () => {
    const path = devDb([{ healed: 1, changes: "[]", key: "kvdiff-p", body: "" }]);
    const first = rowKeys(path);
    const db = new DatabaseSync(path);
    db.exec("UPDATE turns SET fp_version = NULL; PRAGMA user_version = 8;");
    db.close();
    expect(rowKeys(path)).toEqual(first);
  });
});
