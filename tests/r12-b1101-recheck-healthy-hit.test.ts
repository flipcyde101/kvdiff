import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { detectCompaction } from "../src/diff/compaction.js";
import type { TokenUsage } from "../src/types.js";

/*
 * Astra round 12 B11-01: a confirmation re-checked as not a compaction (a structural gap, or no
 * compaction shape) became an ordinary history change whatever its cache reads, and its loss was
 * rebuilt without the healthy-hit margin: a full hit read as a $0 break, and a hit one token short as
 * a counted one-token loss. It now follows the ordinary rules: a healthy hit is no break (kind NONE,
 * measured $0), keeping the gaps found or dropping a note without a shape; a real miss stays an
 * ordinary history change.
 *
 * Fixtures as in r11-b1101-recheck-structural-gaps.test.ts. Original note follows.
 *
 * Astra B11-01: re-checking a compaction an earlier 0.2 development build confirmed told apart only
 * "still confirmed" and "not". When this build's checks find the two requests are not structured as
 * a compaction (a structural gap such as a changed system prompt, or no compaction shape at all),
 * the row became a possible compaction with the old, empty gap list, which claims every structural
 * check passed, and an unknown loss. It is now an ordinary history change: the gaps found are kept
 * (no note at all without a shape) and its loss is rebuilt from the baseline's prompt, like a 0.1.x
 * compaction recorded under the earlier rule. A service-only failure is still a possible compaction.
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
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-b1101h-"));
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


function reopenAsDev(path: string) {
  const db = new DatabaseSync(path);
  db.exec("UPDATE turns SET cost_version = NULL; PRAGMA user_version = 9;");
  db.close();
}

function storedRow(path: string) {
  const db = new DatabaseSync(path);
  const r = db.prepare("SELECT diagnosis_json, break_kind, wasted_usd FROM turns WHERE turn_index = 2").get();
  db.close();
  return r;
}

function expectOrdinary(path: string, gaps: string[] | null) {
  const store = open(path);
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
  open(path).close();
  expect(storedRow(path)).toEqual(first);
}


function expectHit(path: string, gaps: string[] | null) {
  const store = open(path);
  const t = store.getSessionTurns("p")[1];
  expect(t.diagnosis.kind).toBe("NONE");
  expect(t.diagnosis.wastedTokens).toBe(0);
  expect(t.diagnosis.wastedUsd).toBe(0);
  expect(t.diagnosis.summary).toMatch(/healthy cache hit/);
  if (gaps === null) expect(t.diagnosis.compaction).toBeUndefined();
  else expect(t.diagnosis.compaction).toMatchObject({ confidence: "possible", evidenceGaps: gaps, prefixService: "unknown", recacheUsd: null });
  const s = store.getSessionSummary("p")!;
  expect([s.breakCount, s.compactionCount, s.wasteUnknownTurnCount, s.totalWastedUsd]).toEqual([0, 0, 0, 0]);
  expect(store.getLiveSessionSummary("p")).toEqual(s);
  store.close();
  const first = storedRow(path);
  reopenAsDev(path);
  open(path).close();
  expect(storedRow(path)).toEqual(first);
}

// The baseline's prompt is 60,000 tokens; this turn's is a little longer.
describe("B11-01 (round 12): a re-checked confirmation follows the healthy-hit rule", () => {
  const longer = JSON.stringify(body(history(18)));
  const changed = JSON.stringify({ ...currBody, system: system + " Prefer small commits." });

  it("no compaction shape, every baseline token read: a hit with no note", () => {
    expectHit(devDb(usage(60_000, 62_000), { currBody: longer }), null);
  });

  it("no compaction shape, one token short: a hit, not a one-token loss", () => {
    expectHit(devDb(usage(59_999, 62_000), { currBody: longer }), null);
  });

  it("a structural gap with a healthy hit keeps its gap", () => {
    expectHit(devDb(usage(60_000, 62_000), { currBody: changed }), ["context_changed"]);
  });

  it("control: past the margin it is an ordinary history change with its loss", () => {
    expectOrdinary(devDb(usage(50_000, 62_000), { currBody: longer }), null);
  });
});
