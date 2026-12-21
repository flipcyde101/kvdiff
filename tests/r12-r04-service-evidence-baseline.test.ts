import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { detectCompaction } from "../src/diff/compaction.js";
import type { TokenUsage } from "../src/types.js";

/*
 * Astra round 12 R04: a historical note naming its own possible predecessor (predecessorTurnIndex)
 * had its "served" claim checked against the ordinary comparison baseline (prevTurnIndex) instead.
 * A claim the named predecessor supports was cleared, and one only the other turn supported was kept.
 * The claim is now checked against the turn the note names; the ordinary loss still uses prevTurnIndex.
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
const body = (messages: unknown[], sys = system) => ({ model: claude, system: sys, tools, messages });

const longBody = body(history(16));
const otherBody = body([{ role: "user", content: "Rename the config loader." }], "You review pull requests.");
const currBody = body([summary], system + " Prefer small commits.");
const shape = detectCompaction("anthropic", longBody, currBody)!;
const kept = shape.keptTokenBound!;
const fits = kept + shape.newItemBytes;

/** Turns 1 and 2 with the given bodies; turn 3 an ordinary miss against turn 2 whose note names turn 1. */
function devDb(first: object, second: object): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r04-12-"));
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
  const plain = (kind: string) =>
    JSON.stringify({ kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: kind, wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.8 });
  insert.run(1, T0, T0 - 100, claude, JSON.stringify(usage(50_000, 60_000)), 0, "FIRST_TURN", plain("FIRST_TURN"), JSON.stringify(first));
  insert.run(2, T0 + 10_000, T0 + 9_900, claude, JSON.stringify(usage(50_000, 60_000)), 0, "FIRST_TURN", plain("FIRST_TURN"), JSON.stringify(second));
  const curr = usage(kept, fits);
  const uncached = curr.totalPromptTokens - curr.cacheReadTokens;
  const compaction = {
    messagesBefore: 16, messagesAfter: 1, keptMessages: 0, replacedMessages: 16, keptPrefixTokens: curr.cacheReadTokens,
    uncachedTokens: uncached, rewrittenTokens: uncached, cacheWriteTokens: uncached - 10, prefixService: "served",
    recacheUsd: null, confidence: "possible", expected: false, evidenceGaps: ["context_changed"], predecessorTurnIndex: 1,
  };
  insert.run(3, T0 + 30_000, T0 + 29_000, claude, JSON.stringify(curr), 0.027, "HISTORY_MUTATED",
    JSON.stringify({ kind: "HISTORY_MUTATED", byteOffset: 10, jsonPath: "$.system", prevSnippet: "", currSnippet: "", summary: "History changed.", wastedUsd: 0.027, wastedTokens: 9000, wastedMs: null, cacheHitRate: 0.1, prevTurnIndex: 2, compaction }),
    JSON.stringify(currBody));
  db.exec("PRAGMA user_version = 9;");
  db.close();
  return path;
}

function third(path: string) {
  const store = new KvStore(path);
  cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
  const t = store.getSessionTurns("p")[2];
  return { kind: t.diagnosis.kind, service: t.diagnosis.compaction?.prefixService, prev: t.diagnosis.prevTurnIndex, predecessor: t.diagnosis.compaction?.predecessorTurnIndex };
}

describe("R04 (round 12): a note's service claim is checked against the turn it names", () => {
  it("only the named predecessor supports it: kept", () => {
    expect(third(devDb(longBody, otherBody))).toEqual({ kind: "HISTORY_MUTATED", service: "served", prev: 2, predecessor: 1 });
  });

  it("only the ordinary baseline supports it: cleared", () => {
    expect(third(devDb(otherBody, longBody))).toEqual({ kind: "HISTORY_MUTATED", service: "unknown", prev: 2, predecessor: 1 });
  });
});
