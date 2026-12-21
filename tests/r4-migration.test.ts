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

describe("N04: a historical HTTP failure without a generation status is not a complete measurement", () => {
  it("HTTP 500, numeric counters, no generation status", () => {
    const path = previousBuildDb([{ kind: "NONE" }, { kind: "HISTORY_MUTATED", status: 500, cost: 0.4, diagnosis: diag("HISTORY_MUTATED", { wastedUsd: 0.1, wastedTokens: 5_000 }) }]);
    const store = open(path);
    const [, failed] = store.getSessionTurnSummaries("p");
    expect(failed.generationStatus).not.toBe("complete");
    expect(failed.costStatus).toBe("unmeasured");
    expect(failed.costUsd).toBeNull();
    expect(failed.diagnosis.wastedUsd).toBeNull();
    const s = store.getSessionSummary("p")!;
    expect(s.hitRateTurnCount).toBe(1);
    expect(s.breakCount).toBe(0);
    expect(s.totalWastedTokens).toBe(0);
    expect(store.getLiveSessionSummary("p")).toEqual(s);
  });

  it("a live turn recorded with an HTTP error and no generation status is not complete either", () => {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const t = store.recordTurn({
      sessionId: "l", turnIndex: 1, timestampMs: T0, provider: "anthropic", endpoint: "/v1/messages", model: "claude-sonnet-4-5",
      statusCode: 529, latencyMs: 10, healed: false, healChanges: [], usage: full,
      diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 },
      rawRequestBody: "{}",
    });
    expect(t.generationStatus).not.toBe("complete");
    expect(t.costStatus).toBe("unmeasured");
    expect(store.getSessionSummary("l")!.hitRateTurnCount).toBe(0);
  });
});

describe("N05: a reconciled prompt corrects the stored per-turn hit rate", () => {
  it("14.08% stored, 9.01% after the write split raises the prompt to 111,000", () => {
    const usage = { inputTokens: 1_000, cacheReadTokens: 10_000, cacheWriteTokens: 60_000, cacheWrite5mTokens: 100_000, outputTokens: 50, totalPromptTokens: 71_000 };
    const path = previousBuildDb([{ kind: "NONE", usage, hitRate: 10_000 / 71_000, diagnosis: diag("NONE", { cacheHitRate: 10_000 / 71_000, wastedTokens: 0 }) }]);
    const store = open(path);
    const [t] = store.getSessionTurnSummaries("p");
    expect(t.diagnosis.cacheHitRate).toBeCloseTo(10_000 / 111_000, 10);
    const s = store.getSessionSummary("p")!;
    expect(s.avgCacheHitRate).toBeCloseTo(10_000 / 111_000, 10);
    expect(s.weightedCacheHitRate).toBeCloseTo(10_000 / 111_000, 10);
    expect(store.getLiveSessionSummary("p")).toEqual(s);
  });
});

describe("N06: an inferred unreported write is persisted with the usage", () => {
  it("legacy OpenAI usage without write provenance keeps cacheWriteImplied after the migration", () => {
    const path = previousBuildDb([
      { provider: "openai", model: "gpt-6.3-astra", costStatus: "legacy", usage: { inputTokens: 5_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: 5_000 } },
    ]);
    const store = open(path);
    expect(store.getSessionTurnSummaries("p")[0].usage.cacheWriteImplied).toBe(true);
  });
});

describe("M15: four counters without a stored prompt total are not a priced measurement", () => {
  it("the rebuilt total is kept for the hit rate, the price is unavailable", () => {
    const path = previousBuildDb([{ usage: { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50 }, costStatus: "priced" }]);
    const store = open(path);
    const [t] = store.getSessionTurnSummaries("p");
    expect(t.usage.totalPromptTokens).toBe(10_000);
    expect(t.costStatus).toBe("legacy");
    expect(t.costUsd).toBeNull();
  });
});

describe("D03: quarantined usage is never a break or a baseline", () => {
  it("a readable break with unreadable usage becomes USAGE_UNAVAILABLE, keeping the old kind for reference", () => {
    const path = previousBuildDb([
      { kind: "NONE" },
      { kind: "HISTORY_MUTATED", usageRaw: "{not json", wasted: 0.05, diagnosis: diag("HISTORY_MUTATED", { wastedUsd: 0.05, wastedTokens: 9_000, byteOffset: 30 }) },
    ]);
    for (let i = 0; i < 2; i++) {
      const store = open(path);
      const [, q] = store.getSessionTurnSummaries("p");
      expect(q.diagnosis.kind).toBe("USAGE_UNAVAILABLE");
      expect(q.diagnosis.wastedUsd).toBeNull();
      expect(q.diagnosis.wastedTokens ?? null).toBeNull();
      expect(q.diagnosis.quarantinedKind).toBe("HISTORY_MUTATED");
      const s = store.getSessionSummary("p")!;
      expect(s.breakCount).toBe(0);
      expect(s.hitRateTurnCount).toBe(1);
      expect(store.getLiveSessionSummary("p")).toEqual(s);
      // Not a comparison baseline for the next request.
      const raw = new DatabaseSync(path);
      const row = raw.prepare("SELECT break_kind, wasted_usd, cache_hit_rate FROM turns WHERE turn_index = 2").get() as Record<string, unknown>;
      raw.close();
      expect(row).toMatchObject({ break_kind: "USAGE_UNAVAILABLE", wasted_usd: 0, cache_hit_rate: 0 });
      store.close();
    }
  });
});
