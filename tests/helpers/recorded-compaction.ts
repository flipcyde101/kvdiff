import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect } from "vitest";
import { detectCompaction } from "../../src/diff/compaction.js";
import { KvStore } from "../../src/store.js";
import type { TokenUsage } from "../../src/types.js";
import { openStore, tempDir, type Cleanups } from "./cleanup.js";

/*
 * Databases as an earlier 0.2 development build (schema 9) left them, holding a compaction it
 * recorded, for the tests of what this build makes of that record when it opens the file.
 */

export const claude = "claude-sonnet-4-5";
const CC_OPENING = "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: ";
export const summary = { role: "user", content: `${CC_OPENING}a per-event lock now serializes the webhook deliveries.` };
export const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests again.` }));
export const usage = (read: number, total: number): TokenUsage => ({
  inputTokens: 10, cacheReadTokens: read, cacheWriteTokens: total - read - 10, outputTokens: 50, totalPromptTokens: total,
});
export const system = "You are an expert TypeScript systems engineer working on the checkout-service monorepo.";
const tools = [{ name: "bash_exec", description: "Execute a shell command in the workspace.", input_schema: { type: "object" } }];
export const body = (messages: unknown[], sys = system) => ({ model: claude, system: sys, tools, messages });

/** A long history, the same conversation compacted, and the token bounds the rule derives from the two. */
export const prevBody = body(history(16));
export const currBody = body([summary]);
export const shape = detectCompaction("anthropic", prevBody, currBody)!;
export const kept = shape.keptTokenBound!;
export const fits = kept + shape.newItemBytes;

export const T0 = 1_766_000_000_000;

export interface DevTurn {
  startedMs: number | null;
  atMs: number;
  usage: TokenUsage;
  hitRate: number;
  wastedUsd: number;
  kind: string;
  diagnosis: string;
  requestBody: string;
}

/** Write session `p` with these turns to a new schema-9 database; returns its path. */
export function writeDevDb(cleanups: Cleanups, turns: DevTurn[]): string {
  const path = join(tempDir(cleanups, "dev-db"), "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, request_started_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, body_status, fp_version, cost_version)
    VALUES ('p', ?, ?, ?, 'anthropic', '/v1/messages', ?, 200, 10, 0, '[]', ?, 0.01, ?, ?, ?, ?, ?, 'priced', 'complete', 'stored', 1, 1)`);
  turns.forEach((t, i) =>
    insert.run(i + 1, t.atMs, t.startedMs, claude, JSON.stringify(t.usage), t.hitRate, t.wastedUsd, t.kind, t.diagnosis, t.requestBody)
  );
  db.exec("PRAGMA user_version = 9;");
  db.close();
  return path;
}

/** The compaction note a development build stored on a turn with these counts. */
export function recordedNote(curr: TokenUsage, over: Record<string, unknown>): Record<string, unknown> {
  const uncached = curr.totalPromptTokens - curr.cacheReadTokens;
  return {
    messagesBefore: 16, messagesAfter: 1, keptMessages: 0, replacedMessages: 16, keptPrefixTokens: curr.cacheReadTokens,
    uncachedTokens: uncached, rewrittenTokens: uncached, cacheWriteTokens: uncached - 10, prefixService: "served",
    ...over,
  };
}

/** A schema-9 database with turn 1 (the long history) and turn 2 recorded as a confirmed compaction. */
export function confirmedCompactionDb(cleanups: Cleanups, curr: TokenUsage, opts: { currBody?: string; attribution?: string } = {}): string {
  const compaction = recordedNote(curr, {
    recacheUsd: 0.004, confidence: "confirmed", expected: true, ...(opts.attribution ? { attribution: opts.attribution } : {}),
  });
  return writeDevDb(cleanups, [
    {
      atMs: T0, startedMs: T0 - 100, usage: usage(50_000, 60_000), hitRate: 0.5, wastedUsd: 0, kind: "FIRST_TURN",
      diagnosis: JSON.stringify({ kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "first", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.8 }),
      requestBody: JSON.stringify(prevBody),
    },
    {
      atMs: T0 + 30_000, startedMs: T0 + 29_000, usage: curr, hitRate: 0.5, wastedUsd: 0.004, kind: "COMPACTED",
      diagnosis: JSON.stringify({ kind: "COMPACTED", byteOffset: 10, jsonPath: "$.messages[0]", prevSnippet: "", currSnippet: "", summary: "Context compacted.", wastedUsd: 0.004, wastedTokens: curr.totalPromptTokens - curr.cacheReadTokens, wastedMs: null, cacheHitRate: 0.1, prevTurnIndex: 1, compaction }),
      requestBody: opts.currBody ?? JSON.stringify(currBody),
    },
  ]);
}

/** Mark every row as an earlier build's again, so the next open re-evaluates it. */
export function reopenAsDev(path: string): void {
  const db = new DatabaseSync(path);
  db.exec("UPDATE turns SET cost_version = NULL; PRAGMA user_version = 9;");
  db.close();
}

export function storedRow(path: string) {
  const db = new DatabaseSync(path);
  const r = db.prepare("SELECT diagnosis_json, break_kind, wasted_usd FROM turns WHERE turn_index = 2").get();
  db.close();
  return r;
}

/** Turn 2 is an ordinary history change with these structural gaps (null: no compaction note), and stays one. */
export function expectOrdinary(cleanups: Cleanups, path: string, gaps: string[] | null): void {
  const store = openStore(cleanups, path);
  const t = store.getSessionTurns("p")[1];
  expect(t.diagnosis.kind).toBe("HISTORY_MUTATED");
  expect(t.diagnosis.summary).toMatch(/^Recorded by an earlier kvdiff build as a context compaction/);
  expect(t.diagnosis.wastedTokens).toBeGreaterThan(0);
  expect(t.diagnosis.wastedUsd).toBeGreaterThan(0);
  if (gaps === null) expect(t.diagnosis.compaction).toBeUndefined();
  else {
    expect(t.diagnosis.compaction).toMatchObject({ confidence: "possible", expected: false, evidenceGaps: gaps, prefixService: "unknown", recacheUsd: null });
    expect(t.diagnosis.compaction).not.toHaveProperty("attribution");
  }
  const s = store.getSessionSummary("p")!;
  expect(s.compactionCount).toBe(0);
  expect(s.breakCount).toBe(1);
  expect(store.getLiveSessionSummary("p")).toEqual(s);
  store.close();
  // A fixed point: a second re-evaluation leaves the row as it is.
  const first = storedRow(path);
  reopenAsDev(path);
  openStore(cleanups, path).close();
  expect(storedRow(path)).toEqual(first);
}

/** Token counts of the two turns predecessorNoteDb() records, and the note fields its tests share. */
export const noteBase = { messagesBefore: 20, messagesAfter: 1, keptMessages: 0, replacedMessages: 20, keptPrefixTokens: 1_000, rewrittenTokens: 200 };
export const noteDiagnosis = (kind: string, extra: Record<string, unknown>) =>
  JSON.stringify({ kind, byteOffset: 10, jsonPath: "$.messages[0]", prevSnippet: "", currSnippet: "", summary: "old", wastedUsd: 0.027, wastedTokens: 9_000, wastedMs: 1_200, cacheHitRate: 0.1, prevTurnIndex: 1, ...extra });

/** A schema-9 database without request bodies: a first turn, then turn 2 with this kind and stored diagnosis. */
export function bodylessDb(cleanups: Cleanups, kind: string, diagnosis: string): string {
  return writeDevDb(cleanups, [
    {
      atMs: T0, startedMs: null, hitRate: 0.99, wastedUsd: 0, kind: "FIRST_TURN", requestBody: "",
      usage: { inputTokens: 100, cacheReadTokens: 100_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 100_100 },
      diagnosis: JSON.stringify({ kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "first", wastedUsd: null, cacheHitRate: 0.99 }),
    },
    {
      atMs: T0 + 1_000, startedMs: null, hitRate: 0.1, wastedUsd: 0.027, kind, requestBody: "", diagnosis,
      usage: { inputTokens: 9_000, cacheReadTokens: 1_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 },
    },
  ]);
}
