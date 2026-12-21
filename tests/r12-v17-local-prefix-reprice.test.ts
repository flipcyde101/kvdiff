import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/*
 * Neon round 6 V17: live pricing treats a model named `ollama/...`, `local/...` or `vllm/...` as local
 * inference (a real $0) under any provider, but the re-evaluation only recognised the local-openai
 * provider, and the quarantine of unmeasured usage overwrote a stored `local` status. Such a row from
 * an older build became unmeasured or legacy (no cost) instead of local.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const first = JSON.stringify({ kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "first", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0 });

function devDb(model: string, usage: string, costStatus: string): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-v17-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
  db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, request_started_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, body_status, fp_version, cost_version)
    VALUES ('p', 1, 1766000000200, 1766000000000, 'openai', '/v1/chat/completions', ?, 200, 10, 0, '[]', ?, 0, 0, 0, 'FIRST_TURN', ?, '{"messages":[]}', ?, 'complete', 'stored', 6, NULL)`)
    .run(model, usage, first, costStatus);
  db.exec("PRAGMA user_version = 10;");
  db.close();
  return path;
}

function costStatus(path: string): string | undefined {
  const store = new KvStore(path);
  cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
  return store.getSessionTurnSummaries("p")[0]?.costStatus;
}

describe("V17: a local-prefix model under another provider stays local", () => {
  it("usage marked unavailable, stored local", () => {
    expect(costStatus(devDb("ollama/qwen3", '{"usageAvailable":false}', "local"))).toBe("local");
  });

  it("usage without a prompt total, stored legacy (0.1.x)", () => {
    expect(costStatus(devDb("vllm/llama-3", '{"inputTokens":5,"cacheReadTokens":0,"cacheWriteTokens":0,"outputTokens":1}', "legacy"))).toBe("local");
  });

  it("control: a hosted model with unavailable usage is unmeasured", () => {
    expect(costStatus(devDb("gpt-5.4", '{"usageAvailable":false}', "priced"))).toBe("unmeasured");
  });
});
