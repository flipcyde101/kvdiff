import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";

/*
 * Neon round 6 V06 and Astra round 12 (historical continuations): a Responses request naming a
 * parent (previous_response_id) that a 0.1.x or schema-10 build recorded as a first turn kept its
 * measured $0 on re-evaluation, while the same request recorded live has an unknown loss (U08). The
 * re-evaluation now gives it no reliable comparison and an unknown loss, whether the parent was not
 * recorded, failed, or was recorded but never compared. A compared continuation and a genuine
 * opener keep what they have.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const usage = JSON.stringify({ inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 100 });
const diag = (kind: string, prevTurnIndex: number | null) =>
  JSON.stringify({ kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "Initial turn.", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0, prevTurnIndex });
const req = (input: string, previous?: string) =>
  JSON.stringify({ model: "gpt-5.4", ...(previous ? { previous_response_id: previous } : {}), input });

interface Row {
  status?: number;
  kind?: string;
  prev?: number | null;
  responseId?: string;
  body: string;
  stored?: boolean;
  previousResponseId?: string;
}

function devDb(rows: Row[], version = 10): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-v06-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dev.db");
  new KvStore(path).close();
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
  const insert = db.prepare(`
    INSERT INTO turns (session_id, turn_index, timestamp_ms, request_started_ms, provider, endpoint, model, status_code, latency_ms,
      healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
      cost_status, generation_status, body_status, fp_version, cost_version, response_id, previous_response_id)
    VALUES ('p', ?, ?, ?, 'openai', '/v1/responses', 'gpt-5.4', ?, 10, 0, '[]', ?, 0.01, 0, 0, ?, ?, ?, 'priced', ?, ?, 6, 1, ?, ?)`);
  const T0 = 1_766_000_000_000;
  rows.forEach((r, i) => {
    const ok = (r.status ?? 200) < 300;
    insert.run(
      i + 1, T0 + i * 30_000 + 200, T0 + i * 30_000, r.status ?? 200, usage, r.kind ?? "FIRST_TURN", diag(r.kind ?? "FIRST_TURN", r.prev ?? null),
      r.stored === false ? "" : r.body, ok ? "complete" : "provider_error", r.stored === false ? "not_stored" : "stored",
      r.responseId ?? null, r.previousResponseId ?? null
    );
  });
  db.exec(`PRAGMA user_version = ${version};`);
  db.close();
  return path;
}

function last(path: string) {
  const store = new KvStore(path);
  cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
  const t = store.getSessionTurns("p").at(-1)!;
  const summary = store.getSessionSummary("p")!;
  return { unreliable: t.diagnosis.baselineUnreliable === true, wastedUsd: t.diagnosis.wastedUsd, summary: t.diagnosis.summary, unknown: summary.wasteUnknownTurnCount };
}

describe("V06: a historical first turn that names a parent response", () => {
  it("parent never recorded", () => {
    const r = last(devDb([{ body: req("continue", "resp_missing") }]));
    expect(r).toMatchObject({ unreliable: true, wastedUsd: null, unknown: 1 });
    expect(r.summary).toMatch(/no successful recorded turn/);
  });

  it("a 0.1.x-era row: the parent id is read from its stored body", () => {
    const r = last(devDb([{ body: req("continue", "resp_missing") }], 0));
    expect(r).toMatchObject({ unreliable: true, wastedUsd: null, unknown: 1 });
  });

  it("parent recorded but failed", () => {
    const r = last(devDb([{ body: req("start"), status: 500, kind: "USAGE_UNAVAILABLE", responseId: "resp_p" }, { body: req("continue", "resp_p") }]));
    expect(r).toMatchObject({ unreliable: true, wastedUsd: null });
    expect(r.summary).toMatch(/no successful recorded turn/);
  });

  it("parent recorded but never compared", () => {
    const r = last(devDb([{ body: req("start"), responseId: "resp_p" }, { body: req("continue", "resp_p") }]));
    expect(r).toMatchObject({ unreliable: true, wastedUsd: null });
    expect(r.summary).toMatch(/did not compare the two/);
  });

  it("a row without its body keeps the parent its build stored", () => {
    const r = last(devDb([{ body: req("continue", "resp_missing"), stored: false, previousResponseId: "resp_missing" }]));
    expect(r).toMatchObject({ unreliable: true, wastedUsd: null });
  });

  it("control: a compared continuation and a genuine opener keep their measured figures", () => {
    expect(last(devDb([{ body: req("start"), responseId: "resp_p" }, { body: req("continue", "resp_p"), kind: "NONE", prev: 1 }]))).toMatchObject({
      unreliable: false,
      wastedUsd: 0,
    });
    expect(last(devDb([{ body: req("start") }]))).toMatchObject({ unreliable: false, wastedUsd: 0, unknown: 0 });
  });
});
