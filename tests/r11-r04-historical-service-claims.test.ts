import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { detectCompaction } from "../src/diff/compaction.js";
import type { TokenUsage } from "../src/types.js";

/**
 * Astra R04 (round 11 residual): a compaction note an earlier 0.2 development build stored on a turn
 * it did not confirm (an ordinary miss whose request was shaped like a compaction with a structural
 * gap) could keep its claim that the kept part was served, under a proof this build no longer makes.
 * The claim is now checked like a confirmation's, from the stored requests and counts, and cleared
 * (service unknown) when it does not hold or the evidence is gone. The turn's ordinary loss is kept.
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
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r04n-"));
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


const changedBody = { ...currBody, system: system + " Prefer small commits." };
const changedShape = detectCompaction("anthropic", prevBody, changedBody)!;
const keptChanged = changedShape.keptTokenBound!;
const fitsChanged = keptChanged + changedShape.newItemBytes;

/** Turn 2 recorded as an ordinary miss whose note (context changed) claims the kept part was served. */
function servedNote(curr: TokenUsage, currText = JSON.stringify(changedBody)): string {
  const path = devDb(curr, { currBody: currText });
  const db = new DatabaseSync(path);
  db.exec(`UPDATE turns SET break_kind = 'HISTORY_MUTATED', diagnosis_json = json_set(diagnosis_json,
    '$.kind', 'HISTORY_MUTATED', '$.summary', 'History changed.', '$.wastedTokens', 9000, '$.wastedUsd', 0.027,
    '$.compaction.confidence', 'possible', '$.compaction.expected', json('false'),
    '$.compaction.evidenceGaps', json('["context_changed"]'), '$.compaction.recacheUsd', json('null')) WHERE turn_index = 2;`);
  db.close();
  return path;
}

function note(path: string) {
  const store = open(path);
  const t = store.getSessionTurns("p")[1];
  const out = { kind: t.diagnosis.kind, service: t.diagnosis.compaction?.prefixService, gaps: t.diagnosis.compaction?.evidenceGaps, lossKept: (t.diagnosis.wastedTokens ?? 0) > 0 };
  store.close();
  return out;
}

describe("R04: a historical service claim on an unconfirmed note is re-checked", () => {
  it("bounds that cannot hold the measured prompt: the claim is cleared, the ordinary loss kept", () => {
    expect(note(servedNote(usage(keptChanged, fitsChanged + 1)))).toEqual({ kind: "HISTORY_MUTATED", service: "unknown", gaps: ["context_changed"], lossKept: true });
  });

  it("a request body that is gone: the claim is cleared", () => {
    expect(note(servedNote(usage(keptChanged, fitsChanged), ""))).toEqual({ kind: "HISTORY_MUTATED", service: "unknown", gaps: ["context_changed"], lossKept: true });
  });

  it("control: a claim the rule still makes is kept", () => {
    expect(note(servedNote(usage(keptChanged, fitsChanged)))).toEqual({ kind: "HISTORY_MUTATED", service: "served", gaps: ["context_changed"], lossKept: true });
  });
});
