import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/**
 * Astra B9-02 (historical part): a first turn an earlier build recorded with a compaction candidate
 * rejected as opener_sent_before was withheld its comparison because an earlier request had already
 * opened with its first message. Such a turn is no first turn, so its loss is unknown. A build that
 * did not mark it baselineUnreliable left a measured $0; on open it is repaired from the persisted
 * rejection. A first turn without that rejection keeps its measured $0.
 */
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function devDb(diags: Array<Record<string, unknown>>): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-b902-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
  const usage = JSON.stringify({ inputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 9_000, outputTokens: 50, totalPromptTokens: 10_000 });
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, body_status, fp_version, cost_version)
    VALUES ('p', ?, ?, 'anthropic', '/v1/messages', 'claude-sonnet-4-5', 200, 10, 0, '[]', ?, 0.01, 0, 0, 'FIRST_TURN', ?, '', 'priced', 'complete', 'not_stored', 0, 1)`);
  diags.forEach((d, i) =>
    insert.run(i + 1, (i + 1) * 1_000, usage, JSON.stringify({
      kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "Initial turn: warming the prompt cache prefix.",
      wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0, ...d,
    }))
  );
  db.exec("PRAGMA user_version = 9;");
  db.close();
  return path;
}

const rejected = (reason: string) => ({ compactionCandidateRejected: { candidateTurnIndex: 1, link: "unproven", reason } });

describe("B9-02: a stored opener_sent_before rejection repairs the first turn's availability", () => {
  it("unknown loss, the flag and the explanation backfilled, and a second open changes nothing", () => {
    const path = devDb([{}, rejected("opener_sent_before"), rejected("not_compaction")]);
    const read = () => {
      const store = new KvStore(path);
      try {
        return { turns: store.getSessionTurns("p"), summary: store.getSessionSummary("p")!, live: store.getLiveSessionSummary("p") };
      } finally {
        store.close();
      }
    };
    const { turns, summary, live } = read();
    expect(turns.map((t) => t.diagnosis.wastedUsd)).toEqual([0, null, 0]);
    expect(turns[1].diagnosis.baselineUnreliable).toBe(true);
    expect(turns[1].diagnosis.summary).toMatch(/opened with this request's first message/);
    expect(turns[0].diagnosis.baselineUnreliable).toBeUndefined();
    expect(turns[2].diagnosis.baselineUnreliable).toBeUndefined();
    expect(summary.wasteUnknownTurnCount).toBe(1);
    expect(live).toEqual(summary);
    expect(read().turns).toEqual(turns);
  });
});
