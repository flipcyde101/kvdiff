import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/**
 * Owner decision, 2026-12-20 (schema 10): a database an earlier 0.2 development build settled has
 * its compaction rows re-evaluated on open. A loss it counted on an agent's possible compaction
 * (lane Q's kept-prefix shortfall, or an unproven predecessor) becomes an unmeasured loss, never
 * $0; a compaction it confirmed only because nothing was kept is no longer confirmed. A history
 * only shaped like a compaction keeps its loss, and a 0.1.x compaction downgraded to an ordinary
 * miss (D02) is unchanged.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const T0 = 1_766_000_000_000;
const base = { messagesBefore: 20, messagesAfter: 1, keptMessages: 0, replacedMessages: 20, keptPrefixTokens: 1_000, rewrittenTokens: 200 };
const prevUsage = { inputTokens: 100, cacheReadTokens: 100_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 100_100 };
const currUsage = { inputTokens: 9_000, cacheReadTokens: 1_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 };
const diag = (kind: string, extra: Record<string, unknown>) =>
  JSON.stringify({ kind, byteOffset: 10, jsonPath: "$.messages[0]", prevSnippet: "", currSnippet: "", summary: "old", wastedUsd: 0.027, wastedTokens: 9_000, wastedMs: 1_200, cacheHitRate: 0.1, prevTurnIndex: 1, ...extra });

/** A database as the previous 0.2 development build (schema 9) left it, turn 2 holding `d`. */
function devDb(kind: string, d: string): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-s10-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.exec("PRAGMA user_version = 9;");
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, request_started_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, body_status, fp_version, cost_version)
    VALUES ('p', ?, ?, NULL, 'anthropic', '/v1/messages', 'claude-sonnet-4-5', 200, 10, 0, '[]', ?, 0.01, ?, ?, ?, ?, '', 'priced', 'complete', 'stored', 1, 1)`);
  insert.run(1, T0, JSON.stringify(prevUsage), 0.99, 0, "FIRST_TURN", JSON.stringify({ kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "first", wastedUsd: null, cacheHitRate: 0.99 }));
  insert.run(2, T0 + 1_000, JSON.stringify(currUsage), 0.1, 0.027, kind, d);
  db.close();
  return path;
}

function open(path: string): KvStore {
  const store = new KvStore(path);
  cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
  return store;
}

function expectUnmeasured(path: string) {
  const store = open(path);
  const t = store.getSessionTurns("p")[1];
  expect(t.diagnosis.kind).toBe("NONE");
  expect(t.diagnosis.wastedUsd).toBeNull();
  expect(t.diagnosis.wastedTokens).toBe(0);
  expect(t.diagnosis.wastedMs).toBeUndefined();
  expect(t.diagnosis.compaction).toMatchObject({ confidence: "possible", expected: false, prefixService: "unknown", recacheUsd: null });
  expect(t.diagnosis.compaction).not.toHaveProperty("keptShortfallTokens");
  expect(t.diagnosis.compaction).not.toHaveProperty("keptPrefixEmpty");
  expect(t.diagnosis.compaction?.evidenceGaps ?? []).not.toContain("prefix_not_served");
  expect(t.diagnosis.summary).toMatch(/Possible context compaction/);
  expect(t.diagnosis.summary).toMatch(/not measured/);
  expect(t.diagnosis.summary).not.toMatch(/at least/);
  const s = store.getSessionSummary("p")!;
  expect(s.breakCount).toBe(0);
  expect(s.compactionCount).toBe(0);
  expect(s.totalWastedTokens).toBe(0);
  expect(s.wasteUnknownTurnCount).toBeGreaterThanOrEqual(1);
  expect(store.getLiveSessionSummary("p")).toEqual(s);
  return t;
}

describe("schema 10: no compaction loss in stored rows", () => {
  it("the database is upgraded to the 0.2.0 schema", () => {
    const path = devDb("NONE", diag("NONE", { wastedUsd: 0, wastedTokens: 0 }));
    open(path).close();
    const db = new DatabaseSync(path);
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(11);
    db.close();
  });

  it("lane Q's kept-prefix shortfall is unmeasured, its gap and figures gone", () => {
    const compaction = { ...base, confidence: "possible", expected: false, evidenceGaps: ["prefix_not_served"], prefixService: "short", keptShortfallTokens: 9_000, recacheUsd: null };
    expectUnmeasured(devDb("HISTORY_MUTATED", diag("HISTORY_MUTATED", { compaction })));
  });

  it("an agent's compaction of an unproven predecessor, charged as an ordinary miss, is unmeasured", () => {
    const compaction = { ...base, confidence: "possible", expected: false, evidenceGaps: ["baseline_not_proven"], prefixService: "unknown", recacheUsd: null };
    const t = expectUnmeasured(devDb("HISTORY_MUTATED", diag("HISTORY_MUTATED", { compaction })));
    expect(t.diagnosis.compaction?.evidenceGaps).toEqual(["baseline_not_proven"]);
  });

  it("a compaction confirmed only because nothing was kept is no longer confirmed", () => {
    const compaction = { ...base, keptPrefixTokens: 0, confidence: "confirmed", expected: true, evidenceGaps: [], prefixService: "served", keptPrefixEmpty: true, recacheUsd: 0.0034, attribution: "estimated" };
    expectUnmeasured(devDb("COMPACTED", diag("COMPACTED", { compaction, wastedUsd: 0.0034, wastedTokens: 200 })));
  });

  it("a possible compaction an earlier build recorded as a hit with a measured $0 is unmeasured (Astra B10-03)", () => {
    const compaction = { ...base, confidence: "possible", expected: false, evidenceGaps: [], prefixService: "unknown", recacheUsd: null };
    const t = expectUnmeasured(devDb("NONE", diag("NONE", { compaction, wastedUsd: 0, wastedTokens: 0, summary: "Cache hit (100%): prefix stayed stable." })));
    expect(t.diagnosis.summary).not.toMatch(/counted loss/);
    expect(t.diagnosis.summary).toMatch(/as a cache hit/);
  });

  it("control: a hit with a structural-gap note and a possible-predecessor note keep their measured $0", () => {
    for (const compaction of [
      { ...base, confidence: "possible", expected: false, evidenceGaps: ["no_summary_marker"], prefixService: "unknown", recacheUsd: null },
      { ...base, confidence: "possible", expected: false, evidenceGaps: ["baseline_not_proven"], recacheUsd: null, predecessorTurnIndex: 1 },
    ]) {
      const store = open(devDb("NONE", diag("NONE", { compaction, wastedUsd: 0, wastedTokens: 0 })));
      const t = store.getSessionTurns("p")[1];
      expect(t.diagnosis.kind).toBe("NONE");
      expect(t.diagnosis.wastedUsd).toBe(0);
      store.close();
    }
  });

  it("a confirmed compaction with a kept part keeps its one-time re-cache", () => {
    const compaction = { ...base, confidence: "confirmed", expected: true, evidenceGaps: [], prefixService: "served", recacheUsd: 0.0034, attribution: "estimated" };
    const path = devDb("COMPACTED", diag("COMPACTED", { compaction, wastedUsd: 0.0034, wastedTokens: 200 }));
    const store = open(path);
    const t = store.getSessionTurns("p")[1];
    expect(t.diagnosis.kind).toBe("COMPACTED");
    expect(t.diagnosis.compaction?.confidence).toBe("confirmed");
    expect(t.diagnosis.wastedUsd).toBeGreaterThan(0);
    expect(store.getSessionSummary("p")!.compactionCount).toBe(1);
  });

  it("a history only shaped like a compaction keeps its counted loss", () => {
    const compaction = { ...base, confidence: "possible", expected: false, evidenceGaps: ["no_summary_marker"], prefixService: "unknown", recacheUsd: null };
    const store = open(devDb("HISTORY_MUTATED", diag("HISTORY_MUTATED", { compaction })));
    const t = store.getSessionTurns("p")[1];
    expect(t.diagnosis.kind).toBe("HISTORY_MUTATED");
    expect(t.diagnosis.wastedTokens).toBe(9_000);
    expect(t.diagnosis.wastedUsd).toBeGreaterThan(0);
    expect(store.getSessionSummary("p")!.breakCount).toBe(1);
  });

  it("a structural gap beside the retired one keeps its loss, without the retired fields", () => {
    const compaction = { ...base, confidence: "possible", expected: false, evidenceGaps: ["few_replaced", "prefix_not_served"], prefixService: "short", keptShortfallTokens: 9_000, recacheUsd: null };
    const store = open(devDb("HISTORY_MUTATED", diag("HISTORY_MUTATED", { compaction })));
    const t = store.getSessionTurns("p")[1];
    expect(t.diagnosis.kind).toBe("HISTORY_MUTATED");
    expect(t.diagnosis.wastedTokens).toBe(9_000);
    expect(t.diagnosis.compaction).toMatchObject({ evidenceGaps: ["few_replaced"], prefixService: "unknown" });
    expect(t.diagnosis.compaction).not.toHaveProperty("keptShortfallTokens");
  });

  it("a 0.1.x compaction downgraded to an ordinary miss is unchanged (D02)", () => {
    const legacy = diag("COMPACTED", { compaction: { ...base, recacheUsd: 0.03 }, wastedUsd: 0.03, wastedTokens: 9_000 });
    const store = open(devDb("COMPACTED", legacy));
    const t = store.getSessionTurns("p")[1];
    expect(t.diagnosis.kind).toBe("HISTORY_MUTATED");
    expect(t.diagnosis.compaction?.evidenceGaps).toEqual(["baseline_not_proven"]);
    expect(t.diagnosis.summary).toMatch(/^Recorded by an earlier kvdiff build as a context compaction/);
    expect(t.diagnosis.wastedTokens).toBeGreaterThan(0);
  });

  it("the pass is a fixed point: a second re-evaluation changes nothing", () => {
    const compaction = { ...base, confidence: "possible", expected: false, evidenceGaps: ["prefix_not_served"], prefixService: "short", keptShortfallTokens: 9_000, recacheUsd: null };
    const path = devDb("HISTORY_MUTATED", diag("HISTORY_MUTATED", { compaction }));
    open(path).close();
    const read = () => {
      const db = new DatabaseSync(path);
      const r = db.prepare("SELECT diagnosis_json, break_kind, wasted_usd FROM turns WHERE turn_index = 2").get();
      db.close();
      return r;
    };
    const first = read();
    const db = new DatabaseSync(path);
    db.exec("UPDATE turns SET cost_version = NULL; PRAGMA user_version = 9;");
    db.close();
    open(path).close();
    expect(read()).toEqual(first);
  });
});
