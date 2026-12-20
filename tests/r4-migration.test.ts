import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/**
 * Fourth review, N02, D02, N04, N05, N06, M15, D03: historical rows re-evaluated on open never gain
 * evidence they did not have (a known zero loss, a complete generation, an unsupported loss).
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const T0 = 1_766_000_000_000;
const diag = (kind: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, cacheHitRate: 0.5, ...extra });
const full = { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 };

interface Row {
  provider?: string;
  model?: string;
  usage?: unknown;
  usageRaw?: string;
  cost?: number;
  wasted?: number;
  kind?: string;
  diagnosis?: string;
  costStatus?: string;
  generation?: string | null;
  status?: number;
  hitRate?: number;
}

/** A database as the previous 0.2 development build left it: user_version 3, no cost_version column. */
function previousBuildDb(rows: Row[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r4-migr-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "prev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.exec(`DROP INDEX IF EXISTS idx_turns_cost_version_pending; DROP INDEX IF EXISTS idx_turns_excerpt_unverified;
    ALTER TABLE turns DROP COLUMN cost_version; ALTER TABLE turns DROP COLUMN excerpt_unverified; PRAGMA user_version = 3;`);
  db.prepare("INSERT INTO sessions VALUES ('p', 'prev', NULL, 0, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, request_started_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, fp_version, body_status)
    VALUES ('p', ?, ?, ?, ?, '/v1/x', ?, ?, 10, 0, '[]', ?, ?, ?, ?, ?, ?, '', ?, ?, 3, 'stored')`);
  rows.forEach((r, i) => {
    insert.run(
      i + 1,
      T0 + i * 1_000,
      T0 + i * 1_000 - 100,
      r.provider ?? "anthropic",
      r.model ?? "claude-sonnet-4-5",
      r.status ?? 200,
      r.usageRaw ?? JSON.stringify(r.usage ?? full),
      r.cost ?? 0.01,
      r.hitRate ?? 0.5,
      r.wasted ?? 0,
      r.kind ?? "NONE",
      r.diagnosis ?? diag(r.kind ?? "NONE"),
      r.costStatus ?? "priced",
      r.generation ?? null
    );
  });
  db.close();
  return path;
}

function open(path: string): KvStore {
  const store = new KvStore(path);
  cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
  return store;
}

describe("N02: an unmeasured or zero-dollar historical diagnosis is not a known zero loss", () => {
  it("USAGE_UNAVAILABLE with $0 and no lost-token count stays an unknown loss", () => {
    const path = previousBuildDb([
      { kind: "NONE" },
      { kind: "USAGE_UNAVAILABLE", diagnosis: diag("USAGE_UNAVAILABLE"), costStatus: "unmeasured" },
      { kind: "USAGE_UNAVAILABLE", diagnosis: diag("USAGE_UNAVAILABLE", { wastedTokens: 0 }), costStatus: "unmeasured" },
    ]);
    const store = open(path);
    const turns = store.getSessionTurnSummaries("p");
    expect(turns[0].diagnosis).toMatchObject({ wastedUsd: 0, wastedTokens: 0 });
    expect(turns[1].diagnosis.wastedUsd).toBeNull();
    expect(turns[2].diagnosis.wastedUsd).toBeNull();
    const s = store.getSessionSummary("p")!;
    expect(s.totalWastedUsd).toBeNull();
    expect(store.getLiveSessionSummary("p")).toEqual(s);
  });

  it("a zero-dollar hit whose usage is not a measurement is not a known zero either", () => {
    const path = previousBuildDb([{ kind: "NONE", usage: { ...full, usageAvailable: false }, costStatus: "unmeasured" }]);
    const store = open(path);
    expect(store.getSessionTurnSummaries("p")[0].diagnosis.wastedUsd).toBeNull();
    expect(store.getSessionSummary("p")!.totalWastedUsd).toBeNull();
  });
});

describe("D02: an old compaction estimate never becomes an unsupported ordinary loss", () => {
  const oldCompaction = (prevTurnIndex: number | null) =>
    diag("COMPACTED", {
      wastedUsd: 0.3,
      wastedTokens: 98_000,
      wastedMs: 4_000,
      prevTurnIndex,
      summary: "Context compacted (OLD TEXT): $0.3000 re-cache.",
      compaction: { messagesBefore: 12, messagesAfter: 2, keptMessages: 0, replacedMessages: 12, keptPrefixTokens: 2_000, rewrittenTokens: 98_000, recacheUsd: 0.3, expected: true },
    });
  const curr = { inputTokens: 98_000, cacheReadTokens: 2_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 100_000 };
  const prev10k = { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 };

  it("the loss is rebuilt from the baseline: at most the preceding prompt minus the reads", () => {
    const path = previousBuildDb([{ usage: prev10k }, { kind: "COMPACTED", usage: curr, wasted: 0.3, diagnosis: oldCompaction(1) }]);
    const store = open(path);
    const t = store.getSessionTurnSummaries("p")[1];
    expect(t.diagnosis.kind).toBe("HISTORY_MUTATED");
    expect(t.diagnosis.wastedTokens).toBe(8_000);
    expect(t.diagnosis.wastedMs ?? null).toBeNull();
    expect(t.diagnosis.summary).not.toContain("OLD TEXT");
    expect(t.diagnosis.summary).toMatch(/turn #1/);
    // claude-sonnet-4-5: 8,000 uncached tokens at $3/M over the $0.30/M cache read.
    expect(t.diagnosis.wastedUsd).toBeCloseTo((8_000 * 2.7) / 1_000_000, 10);
    expect(store.getSessionSummary("p")!.totalWastedTokens).toBe(8_000);
  });

  it("without an eligible baseline the loss is unknown, not the old re-cache count", () => {
    const path = previousBuildDb([{ status: 500, usage: prev10k }, { kind: "COMPACTED", usage: curr, wasted: 0.3, diagnosis: oldCompaction(1) }]);
    const store = open(path);
    const t = store.getSessionTurnSummaries("p")[1];
    expect(t.diagnosis.kind).toBe("HISTORY_MUTATED");
    expect(t.diagnosis.wastedTokens ?? null).toBeNull();
    expect(t.diagnosis.wastedUsd).toBeNull();
    const s = store.getSessionSummary("p")!;
    expect(s.totalWastedTokens).toBe(0);
    expect(s.totalWastedUsd).toBeNull();
    expect(store.getLiveSessionSummary("p")).toEqual(s);
  });
});
