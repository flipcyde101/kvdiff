import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/**
 * M15, N02, N04, R08, R13 (third review): cost and measurement semantics get their own per-row
 * version, so rows an earlier build already marked priced are re-evaluated once, and rows that can
 * never be repriced are not reloaded on every open.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function tmpDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r3-cost-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "prev.db");
}

const T0 = 1_766_000_000_000;
const diag = (kind: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, cacheHitRate: 0.5, ...extra });
const full = { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 };

/** A database as the previous 0.2 development build left it: user_version 3, no cost_version column. */
function previousBuildDb(rows: Array<Record<string, unknown>>): string {
  const path = tmpDb();
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.exec("DROP INDEX IF EXISTS idx_turns_cost_version_pending; ALTER TABLE turns DROP COLUMN cost_version; PRAGMA user_version = 3;");
  db.prepare("INSERT INTO sessions VALUES ('p', 'prev', NULL, 0, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, request_started_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, fp_version, body_status)
    VALUES ('p', ?, ?, ?, ?, '/v1/x', ?, 200, 10, 0, '[]', ?, ?, 0.5, ?, ?, ?, ?, ?, ?, 3, 'stored')`);
  rows.forEach((r, i) => {
    insert.run(
      i + 1,
      T0 + i * 1_000,
      T0 + i * 1_000 - 100,
      (r.provider as string) ?? "anthropic",
      (r.model as string) ?? "claude-sonnet-4-5",
      JSON.stringify(r.usage ?? full),
      (r.cost as number) ?? 0.01,
      (r.wasted as number) ?? 0,
      (r.kind as string) ?? "NONE",
      (r.diagnosis as string) ?? diag((r.kind as string) ?? "NONE"),
      (r.body as string) ?? "",
      (r.costStatus as string) ?? "priced",
      (r.generation as string | null) ?? null
    );
  });
  db.close();
  return path;
}

function raw(path: string, sql: string): Array<Record<string, unknown>> {
  const db = new DatabaseSync(path);
  try {
    return db.prepare(sql).all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

describe("previous-build rows already marked priced are re-evaluated once", () => {
  const rows = [
    // 1. A failed stream the previous build priced from preliminary counters (N04).
    { generation: "provider_error", cost: 0.08, kind: "HISTORY_MUTATED", diagnosis: diag("HISTORY_MUTATED", { wastedUsd: 0.02, wastedTokens: 5_000 }) },
    // 2. A made-up unlisted model stored with a price, as the previous build did for an alias.
    { provider: "openai", model: "gpt-6.1-astra", cost: 0.5 },
    // 3. A no-loss kind with a positive dollar loss and no token count (N02): unknown, not kept.
    { kind: "PREFIX_TOO_SHORT", wasted: 0.2, diagnosis: diag("PREFIX_TOO_SHORT", { wastedUsd: 0.2 }) },
    // 4. A hit with an explicit $0 and no token count: an explicit zero.
    { kind: "NONE" },
    // 5. A compaction recorded under the earlier, too-broad rule.
    {
      kind: "COMPACTED",
      wasted: 0.01,
      diagnosis: diag("COMPACTED", {
        wastedUsd: 0.01,
        wastedTokens: 3_000,
        prevTurnIndex: 4,
        compaction: { messagesBefore: 3, messagesAfter: 3, keptMessages: 2, replacedMessages: 1, keptPrefixTokens: 7_000, rewrittenTokens: 3_000, recacheUsd: 0.01, expected: true },
      }),
    },
    // 6. Four counters but no prompt total (R08).
    { usage: { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50 }, costStatus: "legacy" },
  ];

  it("reclassifies costs, losses and compactions with the current rules", () => {
    const path = previousBuildDb(rows);
    const store = new KvStore(path);
    cleanups.push(() => store.close());
    const turns = store.getSessionTurnSummaries("p");
    expect(turns[0].costStatus).toBe("unmeasured");
    expect(turns[0].costUsd).toBeNull();
    expect(turns[1].costStatus).toBe("unpriced");
    expect(turns[1].costUsd).toBeNull();
    expect(turns[2].diagnosis.wastedUsd).toBeNull();
    expect(turns[3].diagnosis).toMatchObject({ wastedUsd: 0, wastedTokens: 0 });
    expect(turns[4].diagnosis.kind).toBe("HISTORY_MUTATED");
    expect(turns[4].diagnosis.compaction).toMatchObject({ confidence: "possible", expected: false });
    expect(turns[4].diagnosis.summary).toMatch(/earlier kvdiff build/i);
    expect(turns[5].usage.totalPromptTokens).toBe(10_000);
    // A rebuilt total with no record of which counters were reported backs the hit rate, not a price (M15, fourth review).
    expect(turns[5].costStatus).toBe("legacy");

    const s = store.getSessionSummary("p")!;
    // The failed generation's $0.08 and the alias's $0.50 are no longer spend.
    expect(s.knownCostUsd).toBeCloseTo(turns.filter((t) => t.costUsd !== null).reduce((n, t) => n + (t.costUsd ?? 0), 0), 12);
    expect(s.compactionCount).toBe(0);
    expect(s.breakCount).toBeGreaterThanOrEqual(1);
    // Turn 6 now has a prompt total, so it is a hit-rate turn.
    expect(s.hitRateTurnCount).toBe(5);
    expect(s.totalWastedUsd).toBeNull();
    expect(store.getLiveSessionSummary("p")).toEqual(s);
  });

  it("opens cleanly twice: the second open changes nothing and nothing stays pending", () => {
    const path = previousBuildDb(rows);
    const first = new KvStore(path);
    const before = first.getSessionTurnSummaries("p");
    first.close();
    const second = new KvStore(path);
    cleanups.push(() => second.close());
    expect(second.getSessionTurnSummaries("p")).toEqual(before);
    expect(raw(path, "SELECT COUNT(*) AS n FROM turns WHERE cost_version IS NULL")[0].n).toBe(0);
    expect(raw(path, "PRAGMA user_version")[0].user_version).toBe(12);
  });
});

describe("R13: rows that cannot be repriced are settled once", () => {
  it("marks unresolved legacy rows done instead of reloading their bodies on every open", () => {
    const big = JSON.stringify({ model: "x", messages: [{ role: "user", content: "x".repeat(200_000) }] });
    const path = previousBuildDb(Array.from({ length: 5 }, () => ({ usage: { note: "corrupt" }, costStatus: "legacy", body: big })));
    new KvStore(path).close();
    expect(raw(path, "SELECT COUNT(*) AS n FROM turns WHERE cost_version IS NULL")[0].n).toBe(0);
    expect(raw(path, "SELECT DISTINCT cost_status FROM turns").map((r) => r.cost_status)).toEqual(["legacy"]);
  });
});

describe("N06: legacy OpenAI usage without write provenance", () => {
  it("is repriced with the write premium marked unreported, not as an exact zero", () => {
    const path = previousBuildDb([
      { provider: "openai", model: "gpt-6.3-astra", costStatus: "legacy", usage: { inputTokens: 5_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: 5_000 } },
    ]);
    const store = new KvStore(path);
    cleanups.push(() => store.close());
    const [t] = store.getSessionTurnSummaries("p");
    expect(t.costStatus).toBe("priced");
    expect(t.costUncertainReasons).toEqual(["CACHE_WRITE_UNREPORTED"]);
  });
});
