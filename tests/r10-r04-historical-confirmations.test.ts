import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { detectCompaction } from "../src/diff/compaction.js";
import { evaluateSessionGates } from "../src/cli.js";
import type { TokenUsage } from "../src/types.js";

/**
 * Astra R04 (historical), Neon T05, Astra B10-07: a compaction an earlier 0.2 development build
 * confirmed is checked again on open against this build's rule, from the stored requests and counts.
 * One that the rule no longer confirms (the two size bounds cannot hold the measured prompt, a kept
 * part nothing bounds, a body that is gone) becomes a possible compaction with an unknown loss, no
 * re-cache and no attribution, and its explanation says it had been confirmed. Its evidence gaps are
 * an explicit empty list, so --fail-on-compaction still fails on it and a later compaction can link
 * to it. One that still holds keeps its confirmation and re-cache.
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
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r04h-"));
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

function expectWithdrawn(path: string) {
  const store = open(path);
  const t = store.getSessionTurns("p")[1];
  expect(t.diagnosis.kind).toBe("NONE");
  expect(t.diagnosis.wastedUsd).toBeNull();
  expect(t.diagnosis.wastedTokens).toBe(0);
  expect(t.diagnosis.compaction).toMatchObject({ confidence: "possible", expected: false, prefixService: "unknown", recacheUsd: null, evidenceGaps: [] });
  expect(t.diagnosis.compaction).not.toHaveProperty("attribution");
  expect(t.diagnosis.summary).toMatch(/as a confirmed compaction/);
  expect(t.diagnosis.summary).not.toMatch(/counted loss/);
  const s = store.getSessionSummary("p")!;
  expect(s.compactionCount).toBe(0);
  expect(store.getLiveSessionSummary("p")).toEqual(s);
  // --fail-on-compaction fails on the agent's own compaction (2), it is not insufficient data (3).
  expect(evaluateSessionGates(store, "p", { failOnBreak: false, failOnCompaction: true }).status).toBe("failed");
  return t;
}

describe("historical confirmations are checked against this build's rule", () => {
  it("bounds that cannot hold the measured prompt: withdrawn", () => {
    expectWithdrawn(devDb(usage(kept, fits + 1), { attribution: "upper_bound" }));
  });

  it("the earlier request's body or this one's is gone: withdrawn", () => {
    expectWithdrawn(devDb(usage(kept, fits), { currBody: "" }));
  });

  it("control: a confirmation the rule still makes keeps its re-cache", () => {
    const store = open(devDb(usage(kept, fits)));
    const t = store.getSessionTurns("p")[1];
    expect(t.diagnosis.kind).toBe("COMPACTED");
    expect(t.diagnosis.compaction?.confidence).toBe("confirmed");
    expect(t.diagnosis.wastedUsd).toBeGreaterThan(0);
    expect(store.getSessionSummary("p")!.compactionCount).toBe(1);
  });

  it("a second open changes nothing", () => {
    const path = devDb(usage(kept, fits + 1));
    const first = open(path).getSessionTurns("p");
    expect(open(path).getSessionTurns("p")).toEqual(first);
  });
});

describe("B10-07, T05: a compaction confirmed only because nothing was kept", () => {
  it("explains its former confirmation and keeps an explicit empty gap list", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-b1007-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = devDb(usage(0, 4_000), { attribution: "upper_bound" });
    const db = new DatabaseSync(path);
    db.prepare("UPDATE turns SET diagnosis_json = json_set(diagnosis_json, '$.compaction.keptPrefixEmpty', json('true')) WHERE turn_index = 2").run();
    db.close();
    expectWithdrawn(path);
  });
});
