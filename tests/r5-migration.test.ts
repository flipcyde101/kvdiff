import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { FINGERPRINT_VERSION } from "../src/diff/thread.js";

/**
 * Fifth review, N02, N05, N06, D02, D03 (the version-4 financial migration gap): a database a 0.2
 * development build already settled (user_version 1-6, cost_version and fp_version set) is
 * recomputed from its stored data exactly like a 0.1.x upgrade, and a second open changes nothing.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const T0 = 1_766_000_000_000;
const diag = (kind: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.5, ...extra });
const full = { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 };

interface Row {
  provider?: string;
  model?: string;
  usage?: unknown;
  cost?: number;
  wasted?: number;
  kind?: string;
  diagnosis?: string;
  costStatus?: string;
  hitRate?: number;
  body?: string;
  fpVersion?: number;
}

/** A database as a settled development build left it: every column present, every row versioned. */
function settledDevDb(rows: Row[], userVersion = 4): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r5-migr-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA user_version = ${userVersion};`);
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, request_started_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, fp_version, body_status, cost_version, first_user_hash, system_hash, message_count)
    VALUES ('p', ?, ?, ?, ?, '/v1/x', ?, 200, 10, 0, '[]', ?, ?, ?, ?, ?, ?, ?, ?, 'complete', ?, 'stored', 1, 'stale', 'stale', 9)`);
  rows.forEach((r, i) => {
    insert.run(
      i + 1,
      T0 + i * 1_000,
      T0 + i * 1_000 - 100,
      r.provider ?? "anthropic",
      r.model ?? "claude-sonnet-4-5",
      JSON.stringify(r.usage ?? full),
      r.cost ?? 0.01,
      r.hitRate ?? 0.5,
      r.wasted ?? 0,
      r.kind ?? "NONE",
      r.diagnosis ?? diag(r.kind ?? "NONE"),
      r.body ?? "",
      r.costStatus ?? "priced",
      r.fpVersion ?? 2
    );
  });
  db.close();
  return path;
}

function open(path: string): KvStore {
  const store = new KvStore(path);
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      /* closed */
    }
  });
  return store;
}

function raw(path: string, sql: string): Array<Record<string, unknown>> {
  const db = new DatabaseSync(path);
  try {
    return db.prepare(sql).all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

/** Everything a reader sees: raw rows, hydrated turns and both summaries. */
function snapshot(path: string) {
  const store = open(path);
  const out = {
    rows: raw(path, "SELECT id, break_kind, cache_hit_rate, wasted_usd, cost_status, cost_usd, usage_json, diagnosis_json, fp_version, first_user_hash, cost_version FROM turns ORDER BY id"),
    turns: store.getSessionTurnSummaries("p"),
    summary: store.getSessionSummary("p"),
    live: store.getLiveSessionSummary("p"),
  };
  store.close();
  return out;
}

// What the fourth-round build left behind, one row per finding.
const prev10k = { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 };
const downgraded = diag("HISTORY_MUTATED", {
  wastedUsd: 0.2646,
  wastedTokens: 98_000,
  prevTurnIndex: 1,
  summary:
    "Recorded by an earlier kvdiff build as a context compaction under a rule that also matched ordinary edits, so it is counted as an ordinary miss. Context compacted (OLD TEXT).",
  compaction: {
    messagesBefore: 12, messagesAfter: 2, keptMessages: 0, replacedMessages: 12, keptPrefixTokens: 2_000, rewrittenTokens: 98_000,
    recacheUsd: null, expected: false, confidence: "possible", evidenceGaps: ["baseline_not_proven"],
  },
});
const curr100k = { inputTokens: 98_000, cacheReadTokens: 2_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 100_000 };
// Write buckets above the reported total: the billed prompt is 1,000 + 9,000 + 4,000 = 14,000.
const splitAbove = { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 2_000, cacheWrite5mTokens: 1_000, cacheWrite1hTokens: 3_000, outputTokens: 50, totalPromptTokens: 12_000 };

describe("a settled development database is recomputed like a 0.1.x upgrade", () => {
  for (const userVersion of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`user_version ${userVersion}: every finding of the version-4 gap is repaired, and a second open changes nothing`, () => {
      const body = JSON.stringify({ model: "claude-sonnet-4-5", system: "sys", messages: [{ role: "user", content: "hi" }] });
      const path = settledDevDb(
        [
          { usage: prev10k, body },
          // D02: an old compaction already downgraded with its 98,000-token re-cache as the loss.
          { kind: "HISTORY_MUTATED", usage: curr100k, wasted: 0.2646, diagnosis: downgraded },
          // N05: the stored per-turn rate is reads over the reported total (9,000 / 12,000).
          { usage: splitAbove, hitRate: 0.75, diagnosis: diag("NONE", { cacheHitRate: 0.75 }) },
          // N06: an older OpenAI row whose zero write count was never reported.
          { provider: "openai", model: "gpt-5.4", usage: { inputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 1_000 } },
          // N02: an unmeasured turn that acquired a synthetic known zero.
          { kind: "USAGE_UNAVAILABLE", usage: { ...full, usageAvailable: false }, costStatus: "unmeasured", diagnosis: diag("USAGE_UNAVAILABLE") },
          // D03: quarantined usage that kept its old break kind.
          { kind: "HISTORY_MUTATED", usage: { usageAvailable: false }, costStatus: "unmeasured", diagnosis: diag("HISTORY_MUTATED", { wastedTokens: 5_000 }) },
        ],
        userVersion
      );

      const first = snapshot(path);
      expect(raw(path, "PRAGMA user_version")[0].user_version).toBe(12);

      // Fingerprints: recomputed from the stored body, not the stale columns.
      expect(first.rows[0].fp_version).toBe(FINGERPRINT_VERSION);
      expect(first.rows[0].first_user_hash).not.toBe("stale");

      // D02: bounded by the 10,000-token baseline.
      const d02 = first.turns[1];
      expect(d02.diagnosis.kind).toBe("HISTORY_MUTATED");
      expect(d02.diagnosis.wastedTokens).toBe(8_000);
      expect(d02.diagnosis.wastedUsd).toBeCloseTo((8_000 * 2.7) / 1_000_000, 10);
      expect(d02.diagnosis.summary).not.toContain("OLD TEXT");

      // N05: the per-turn rate uses the billed prompt (9,000 / 14,000), in the row and the diagnosis.
      expect(first.rows[2].cache_hit_rate).toBeCloseTo(9_000 / 14_000, 10);
      expect(first.turns[2].diagnosis.cacheHitRate).toBeCloseTo(9_000 / 14_000, 10);

      // N06: the inferred write is recorded with the usage.
      expect(first.turns[3].usage.cacheWriteImplied).toBe(true);

      // N02: no known zero for an unmeasured turn.
      expect(first.turns[4].diagnosis.wastedUsd).toBeNull();

      // D03: unavailable usage is USAGE_UNAVAILABLE everywhere.
      expect(first.rows[5].break_kind).toBe("USAGE_UNAVAILABLE");
      expect(first.turns[5].diagnosis.kind).toBe("USAGE_UNAVAILABLE");
      expect(first.turns[5].diagnosis.wastedTokens ?? null).toBeNull();

      const s = first.summary!;
      expect(s.breakCount).toBe(1);
      expect(s.totalWastedTokens).toBe(8_000);
      expect(first.live).toEqual(s);

      // A second open is a no-op: raw rows, hydrated turns and summaries are identical.
      const second = snapshot(path);
      expect(second.rows).toEqual(first.rows);
      expect(second.turns).toEqual(first.turns);
      expect(second.summary).toEqual(first.summary);
      expect(second.live).toEqual(first.live);
    });
  }

  it("a 0.2.0 database (user_version 11) is not recomputed again", () => {
    const path = settledDevDb([{ usage: splitAbove, hitRate: 0.75, diagnosis: diag("NONE", { cacheHitRate: 0.75 }) }], 11);
    const s = snapshot(path);
    expect(s.rows[0].cache_hit_rate).toBe(0.75);
    expect(s.rows[0].fp_version).toBe(2);
  });
});

describe("F04/F05: a legacy compaction's baseline must be an earlier turn of the same provider", () => {
  const legacy = (prevTurnIndex: number) =>
    diag("COMPACTED", {
      wastedUsd: 0.3,
      wastedTokens: 98_000,
      prevTurnIndex,
      summary: "Context compacted (OLD TEXT).",
      compaction: { messagesBefore: 12, messagesAfter: 2, keptMessages: 0, replacedMessages: 12, keptPrefixTokens: 2_000, rewrittenTokens: 98_000, recacheUsd: 0.3, expected: true },
    });

  it("a reference to the row itself leaves the loss unknown", () => {
    const path = settledDevDb([{ kind: "COMPACTED", usage: curr100k, wasted: 0.3, diagnosis: legacy(1) }], 0);
    const t = snapshot(path).turns[0];
    expect(t.diagnosis.kind).toBe("HISTORY_MUTATED");
    expect(t.diagnosis.wastedTokens ?? null).toBeNull();
    expect(t.diagnosis.wastedUsd).toBeNull();
    expect(t.diagnosis.summary).toMatch(/no eligible earlier turn/);
  });

  it("a reference to another provider's turn leaves the loss unknown", () => {
    const path = settledDevDb(
      [{ provider: "openai", model: "gpt-5.4", usage: prev10k }, { kind: "COMPACTED", usage: curr100k, wasted: 0.3, diagnosis: legacy(1) }],
      0
    );
    const t = snapshot(path).turns[1];
    expect(t.diagnosis.wastedTokens ?? null).toBeNull();
    expect(t.diagnosis.wastedUsd).toBeNull();
  });

  it("a rebuilt loss is described as an estimate bounded by the baseline's prompt, not as cached tokens", () => {
    const path = settledDevDb([{ usage: prev10k }, { kind: "COMPACTED", usage: curr100k, wasted: 0.3, diagnosis: legacy(1) }], 0);
    const t = snapshot(path).turns[1];
    expect(t.diagnosis.wastedTokens).toBe(8_000);
    expect(t.diagnosis.summary).toMatch(/Estimated ordinary loss: 8,000 .*bounded by baseline turn #1's 10,000-token prompt/);
    expect(t.diagnosis.summary).not.toMatch(/previously cached/);
  });

  it("unmeasured current usage is named as the reason, not the baseline", () => {
    const path = settledDevDb(
      [{ usage: prev10k }, { kind: "COMPACTED", usage: { ...curr100k, usageAvailable: false }, wasted: 0.3, diagnosis: legacy(1) }],
      0
    );
    const t = snapshot(path).turns[1];
    expect(t.diagnosis.wastedUsd).toBeNull();
    expect(t.diagnosis.summary).not.toMatch(/baseline turn's prompt size/);
  });
});
