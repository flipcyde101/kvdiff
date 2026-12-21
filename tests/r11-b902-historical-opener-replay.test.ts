import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/**
 * Astra B9-02 (round 11 residual): an earlier 0.2 development build searched for an earlier turn
 * that opened with a request's first message only when a compaction candidate existed. A one-message
 * request [S] after a longer turn [S, T] was then recorded as a measured $0 first turn, with no
 * rejection stored for the re-evaluation to repair. The re-evaluation now looks for that earlier
 * opener itself, under the live search's rules (same session, provider and key, an eligible turn
 * that started earlier), so the turn has no reliable comparison and an unknown loss. A genuinely
 * new opener keeps its measured $0.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const S = { role: "user", content: "Fix the flaky upload test." };
const T = { role: "assistant", content: "Looking." };
const body = (messages: unknown[]) => JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 8, system: "sys", messages });
const usage = JSON.stringify({ inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 2_000, outputTokens: 5, totalPromptTokens: 2_100 });
const first = JSON.stringify({ kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "Initial turn: warming the prompt cache prefix.", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0 });

function devDb(bodies: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-b902-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, request_started_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, body_status, fp_version, cost_version)
    VALUES ('p', ?, ?, ?, 'anthropic', '/v1/messages', 'claude-sonnet-4-5', 200, 10, 0, '[]', ?, 0.01, 0, 0, 'FIRST_TURN', ?, ?, 'priced', 'complete', 'stored', 6, 1)`);
  const T0 = 1_766_000_000_000;
  bodies.forEach((b, i) => insert.run(i + 1, T0 + i * 30_000 + 200, T0 + i * 30_000, usage, first, b));
  db.exec("PRAGMA user_version = 10;");
  db.close();
  return path;
}

function turns(path: string) {
  const store = new KvStore(path);
  cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
  return store.getSessionTurns("p").map((t) => ({ unreliable: t.diagnosis.baselineUnreliable === true, wastedUsd: t.diagnosis.wastedUsd }));
}

describe("B9-02: a historical one-message replay of an earlier opener", () => {
  it("[S, T] then [S]: the second turn has no reliable comparison and an unknown loss", () => {
    expect(turns(devDb([body([S, T]), body([S])]))).toEqual([
      { unreliable: false, wastedUsd: 0 },
      { unreliable: true, wastedUsd: null },
    ]);
  });

  it("control: a new opener keeps its measured $0", () => {
    const other = { role: "user", content: "Rename the config loader." };
    expect(turns(devDb([body([S, T]), body([other])]))).toEqual([
      { unreliable: false, wastedUsd: 0 },
      { unreliable: false, wastedUsd: 0 },
    ]);
  });
});
