import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { detectCompaction } from "../src/diff/compaction.js";
import type { TokenUsage } from "../src/types.js";

/**
 * Neon U09: re-checking a compaction an earlier 0.2 development build confirmed used the turn the row
 * named as its baseline without the checks every other comparison applies. A row whose own
 * generation did not complete stayed confirmed on disk, and so did one compared with a baseline that
 * failed, ran on another model, started after it, or comes after it in the session. Such a row now
 * loses its confirmation like any whose evidence does not hold.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const claude = "claude-sonnet-4-5";
const CC_OPENING = "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: ";
const summary = { role: "user", content: `${CC_OPENING}a per-event lock now serializes the webhook deliveries.` };
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests again.` }));
const usage = (read: number, total: number): TokenUsage => ({
  inputTokens: 10, cacheReadTokens: read, cacheWriteTokens: total - read - 10, outputTokens: 50, totalPromptTokens: total,
});
const system = "You are an expert TypeScript systems engineer working on the checkout-service monorepo.";
const tools = [{ name: "bash_exec", description: "Execute a shell command in the workspace.", input_schema: { type: "object" } }];
const body = (messages: unknown[]) => ({ model: claude, system, tools, messages });

const prevBody = body(history(16));
const currBody = body([summary]);
const shape = detectCompaction("anthropic", prevBody, currBody)!;
const kept = shape.keptTokenBound!;
const fits = kept + shape.newItemBytes;

/** A schema-9 database with turn 1 (the long history) and turn 2 recorded as a confirmed compaction. */
function devDb(curr: TokenUsage, opts: { currBody?: string; attribution?: string } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-u09-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, request_started_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, body_status, fp_version, cost_version)
    VALUES ('p', ?, ?, ?, 'anthropic', '/v1/messages', ?, 200, 10, 0, '[]', ?, 0.01, 0.5, ?, ?, ?, ?, 'priced', 'complete', 'stored', 1, 1)`);
  const T0 = 1_766_000_000_000;
  insert.run(1, T0, T0 - 100, claude, JSON.stringify(usage(50_000, 60_000)), 0, "FIRST_TURN",
    JSON.stringify({ kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "first", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.8 }),
    JSON.stringify(prevBody));
  const uncached = curr.totalPromptTokens - curr.cacheReadTokens;
  const compaction = {
    messagesBefore: 16, messagesAfter: 1, keptMessages: 0, replacedMessages: 16, keptPrefixTokens: curr.cacheReadTokens,
    uncachedTokens: uncached, rewrittenTokens: uncached, cacheWriteTokens: uncached - 10, prefixService: "served",
    recacheUsd: 0.004, confidence: "confirmed", expected: true, ...(opts.attribution ? { attribution: opts.attribution } : {}),
  };
  insert.run(2, T0 + 30_000, T0 + 29_000, claude, JSON.stringify(curr), 0.004, "COMPACTED",
    JSON.stringify({ kind: "COMPACTED", byteOffset: 10, jsonPath: "$.messages[0]", prevSnippet: "", currSnippet: "", summary: "Context compacted.", wastedUsd: 0.004, wastedTokens: uncached, wastedMs: null, cacheHitRate: 0.1, prevTurnIndex: 1, compaction }),
    opts.currBody ?? JSON.stringify(currBody));
  db.exec("PRAGMA user_version = 9;");
  db.close();
  return path;
}

function open(path: string): KvStore {
  const store = new KvStore(path);
  cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
  return store;
}


function confirmation(path: string, sql?: string) {
  if (sql) {
    const db = new DatabaseSync(path);
    db.exec(sql);
    db.close();
  }
  const store = open(path);
  const t = store.getSessionTurns("p").find((x) => x.diagnosis.prevTurnIndex !== undefined && x.diagnosis.compaction)!;
  const compactions = store.getSessionSummary("p")!.compactionCount;
  store.close();
  // What is on disk, not only what a read normalizes.
  const db = new DatabaseSync(path);
  const row = db.prepare("SELECT break_kind, json_extract(diagnosis_json, '$.compaction.confidence') AS c FROM turns WHERE id = ?").get(t.id) as { break_kind: string; c: string };
  db.close();
  return { kind: t.diagnosis.kind, confidence: t.diagnosis.compaction?.confidence, compactions, stored: [row.break_kind, row.c] };
}
const withdrawn = { kind: "NONE", confidence: "possible", compactions: 0, stored: ["NONE", "possible"] };

describe("U09: a historical confirmation is re-checked with the ordinary baseline rules", () => {
  it("a row whose own generation did not complete", () => {
    expect(confirmation(devDb(usage(kept, fits)), "UPDATE turns SET generation_status = 'unterminated' WHERE turn_index = 2;")).toEqual(withdrawn);
  });

  it("a baseline that failed", () => {
    expect(confirmation(devDb(usage(kept, fits)), "UPDATE turns SET status_code = 500, generation_status = NULL WHERE turn_index = 1;")).toEqual(withdrawn);
  });

  it("a baseline on another model", () => {
    expect(confirmation(devDb(usage(kept, fits)), "UPDATE turns SET model = 'claude-opus-4-1' WHERE turn_index = 1;")).toEqual(withdrawn);
  });

  it("a baseline that started after the row", () => {
    expect(confirmation(devDb(usage(kept, fits)), "UPDATE turns SET request_started_ms = request_started_ms + 60000 WHERE turn_index = 1;")).toEqual(withdrawn);
  });

  it("a baseline that comes after the row in the session", () => {
    expect(confirmation(devDb(usage(kept, fits)), "UPDATE turns SET turn_index = 3 WHERE turn_index = 1; UPDATE turns SET diagnosis_json = json_set(diagnosis_json, '$.prevTurnIndex', 3) WHERE turn_index = 2;")).toEqual(withdrawn);
  });

  it("control: an eligible baseline keeps the confirmation", () => {
    expect(confirmation(devDb(usage(kept, fits)))).toEqual({ kind: "COMPACTED", confidence: "confirmed", compactions: 1, stored: ["COMPACTED", "confirmed"] });
  });
});
