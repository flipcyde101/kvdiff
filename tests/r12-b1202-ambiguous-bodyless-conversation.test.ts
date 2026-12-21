import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";

/*
 * Astra round 12 B12-02: a schema-10 database keeps the fingerprint of a row whose body is gone. A
 * Responses row fingerprinted before version 7 has no server-conversation partition, so its key
 * cannot tell `conversation: "conv_A"` from a stateless request. The re-evaluation's opener check
 * matched such a row and marked a later stateless request of another conversation as a replay
 * (unknown loss). A bodyless Responses row fingerprinted before version 7 is no evidence of the same
 * conversation now; a Chat Completions row, which has no server conversation, still is.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const S = { role: "user", content: "Fix the flaky upload test." };
const T = { role: "assistant", content: "Looking." };
const usage = JSON.stringify({ inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 100 });
const first = JSON.stringify({ kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "Initial turn.", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0 });

function devDb(endpoint: string, earlierBody: object, laterBody: object): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-b1202-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
  const fp = extractConversationFingerprint("openai", Buffer.from(JSON.stringify(earlierBody)));
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, request_started_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, body_status, fp_version, cost_version, first_user_hash, explicit_key, message_count)
    VALUES ('p', ?, ?, ?, 'openai', ?, 'gpt-5.4', 200, 10, 0, '[]', ?, 0.01, 0, 0, 'FIRST_TURN', ?, ?, 'priced', 'complete', ?, 6, 1, ?, NULL, ?)`);
  const T0 = 1_766_000_000_000;
  // The earlier row's body is gone; its version-6 key is NULL whatever conversation it was in.
  insert.run(1, T0 + 200, T0, endpoint, usage, first, "", "not_stored", fp.firstUserHash, fp.messageCount);
  insert.run(2, T0 + 30_200, T0 + 30_000, endpoint, usage, first, JSON.stringify(laterBody), "stored", null, 0);
  db.exec("PRAGMA user_version = 10;");
  db.close();
  return path;
}

function later(path: string) {
  const store = new KvStore(path);
  cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
  const t = store.getSessionTurns("p").at(-1)!;
  return { unreliable: t.diagnosis.baselineUnreliable === true, wastedUsd: t.diagnosis.wastedUsd };
}

describe("B12-02: a bodyless pre-version-7 Responses row proves no shared conversation", () => {
  it("conv_A [S, T] (body gone), then a stateless [S]: a new opener, measured $0", () => {
    const path = devDb("/v1/responses", { model: "gpt-5.4", conversation: "conv_A", input: [S, T] }, { model: "gpt-5.4", input: [S] });
    expect(later(path)).toEqual({ unreliable: false, wastedUsd: 0 });
  });

  it("control: a Chat Completions row has no server conversation, so the replay still counts", () => {
    const path = devDb("/v1/chat/completions", { model: "gpt-5.4", messages: [S, T] }, { model: "gpt-5.4", messages: [S] });
    expect(later(path)).toEqual({ unreliable: true, wastedUsd: null });
  });
});
