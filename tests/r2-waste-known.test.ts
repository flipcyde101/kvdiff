import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import { evaluateCiGates } from "../src/cli.js";
import { formatExitSummary, formatTurnLine } from "../src/launcher/hud.js";
import type { CacheBreakKind, CacheDiagnosis, GenerationStatus, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function memStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  return store;
}

const usage = (prompt: number, read: number, extra: Partial<TokenUsage> = {}): TokenUsage => ({
  inputTokens: prompt - read,
  cacheReadTokens: read,
  cacheWriteTokens: 0,
  outputTokens: 100,
  totalPromptTokens: prompt,
  usageAvailable: true,
  reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true },
  ...extra,
});

function turn(
  sessionId: string,
  turnIndex: number,
  opts: {
    provider?: ProviderKind;
    model?: string;
    usage?: TokenUsage;
    kind?: CacheBreakKind;
    wastedUsd?: number | null;
    wastedTokens?: number;
    generationStatus?: GenerationStatus;
    diagnosis?: Partial<CacheDiagnosis>;
  } = {}
): Omit<TurnRecord, "id"> {
  const u = opts.usage ?? usage(10_000, turnIndex === 1 ? 0 : 9_000);
  return {
    sessionId,
    turnIndex,
    timestampMs: 1_766_000_000_000 + turnIndex * 1_000,
    provider: opts.provider ?? "openai",
    endpoint: "/v1/chat/completions",
    model: opts.model ?? "gpt-5.4",
    statusCode: 200,
    latencyMs: 30,
    healed: false,
    healChanges: [],
    usage: u,
    costUsd: null,
    generationStatus: opts.generationStatus,
    diagnosis: {
      kind: opts.kind ?? (turnIndex === 1 ? "FIRST_TURN" : "NONE"),
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "",
      wastedUsd: opts.wastedUsd === undefined ? 0 : opts.wastedUsd,
      wastedTokens: opts.wastedTokens ?? 0,
      cacheHitRate: u.totalPromptTokens > 0 ? u.cacheReadTokens / u.totalPromptTokens : 0,
      ...opts.diagnosis,
    },
    rawRequestBody: `{"messages":[{"role":"user","content":"${turnIndex}"}]}`,
  };
}

describe("N02: a dollar loss without a recorded token loss is not known waste", () => {
  it("withholds a historical paid loss whose diagnosis has no wastedTokens", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-n02-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "legacy.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, label TEXT NOT NULL, command TEXT, healed INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL);
      CREATE TABLE turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL,
        timestamp_ms INTEGER NOT NULL, provider TEXT NOT NULL, endpoint TEXT NOT NULL, model TEXT NOT NULL,
        status_code INTEGER NOT NULL, latency_ms INTEGER NOT NULL, healed INTEGER NOT NULL DEFAULT 0,
        heal_changes_json TEXT NOT NULL, usage_json TEXT NOT NULL, cost_usd REAL NOT NULL,
        cache_hit_rate REAL NOT NULL, wasted_usd REAL NOT NULL, break_kind TEXT NOT NULL,
        diagnosis_json TEXT NOT NULL, raw_request_body TEXT NOT NULL);
      INSERT INTO sessions VALUES ('old', 'old', NULL, 0, 1);
    `);
    const ins = db.prepare(
      "INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms, healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body) VALUES ('old', ?, ?, 'anthropic', '/v1/messages', ?, 200, 10, 0, '[]', ?, 0.02, 0.1, ?, ?, ?, '')"
    );
    // Usage without counters (stays legacy) and an unknown model (becomes unpriced): neither has a price.
    ins.run(1, 1_000, "claude-sonnet-4-5", "{}", 0.004,
      "HISTORY_MUTATED", JSON.stringify({ kind: "HISTORY_MUTATED", byteOffset: 1, jsonPath: "$", prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0.004, cacheHitRate: 0.1 }));
    ins.run(2, 2_000, "mystery-model", JSON.stringify({ inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 1 }), 0.004,
      "HISTORY_MUTATED", JSON.stringify({ kind: "HISTORY_MUTATED", byteOffset: 1, jsonPath: "$", prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0.004, cacheHitRate: 0.1 }));
    db.close();

    for (let open = 0; open < 2; open++) {
      const store = new KvStore(dbPath);
      const turns = store.getSessionTurnSummaries("old");
      expect(turns.map((t) => t.costStatus)).toEqual(["legacy", "unpriced"]);
      expect(turns.map((t) => t.diagnosis.wastedUsd)).toEqual([null, null]);
      const s = store.getSessionSummary("old")!;
      expect(s.knownWastedUsd).toBeNull();
      expect(s.totalWastedUsd).toBeNull();
      const live = store.getLiveSessionSummary("old")!;
      expect(live.knownWastedUsd).toBeNull();
      store.close();
    }
  });

  it("applies the same rule to new turns and to the incremental aggregate", () => {
    const store = memStore();
    store.createSession({ id: "u", label: "u", healed: false });
    expect(store.getLiveSessionSummary("u")!.turnCount).toBe(0);
    const t = store.recordTurn(
      turn("u", 1, { model: "mystery-model", kind: "HISTORY_MUTATED", wastedUsd: 0.004, diagnosis: { wastedTokens: undefined } })
    );
    expect(t.diagnosis.wastedUsd).toBeNull();
    for (const s of [store.getLiveSessionSummary("u")!, store.getSessionSummary("u")!]) {
      expect(s.knownWastedUsd).toBeNull();
      expect(s.totalWastedUsd).toBeNull();
    }
    // An explicit zero loss stays a real $0 at any price.
    store.recordTurn(turn("u", 2, { model: "mystery-model", kind: "NONE", wastedUsd: 0, wastedTokens: 0 }));
    expect(store.getLiveSessionSummary("u")!.knownWastedUsd).toBe(0);
    expect(store.getSessionSummary("u")!.knownWastedUsd).toBe(0);
  });
});


describe("R06: the SQL known-waste predicate is two-valued", () => {
  it("an unpriced zero-dollar miss without a token count is an unknown loss in SQL and in the fold", () => {
    const store = memStore();
    store.createSession({ id: "m", label: "m", healed: false });
    store.recordTurn(turn("m", 1));
    // A priced miss with a known loss.
    store.recordTurn(turn("m", 2, { kind: "HISTORY_MUTATED", wastedUsd: 0.002, wastedTokens: 800 }));
    // An unpriced miss that stored $0 but no token count: neither known waste nor provably zero.
    store.recordTurn(turn("m", 3, { model: "mystery-model", kind: "HISTORY_MUTATED", wastedUsd: 0, diagnosis: { wastedTokens: undefined } }));
    const s = store.getSessionSummary("m")!;
    expect(s.knownWastedUsd).toBeCloseTo(0.002, 12);
    expect(s.totalWastedUsd).toBeNull();
    const t3 = store.getSessionTurnSummaries("m")[2];
    expect(t3.diagnosis.wastedUsd).toBeNull();
    const live = store.getLiveSessionSummary("m")!;
    expect(live.knownWastedUsd).toBeCloseTo(s.knownWastedUsd!, 12);
    expect(live.totalWastedUsd).toBeNull();
  });
});

describe("R06: stored rows the writer would not produce", () => {
  it("a stored unpriced $0 without a token count counts as unknown in SQL as in hydration", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-r06-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "r06.db");
    const first = new KvStore(dbPath);
    first.createSession({ id: "r", label: "r", healed: false });
    first.recordTurn(turn("r", 1));
    first.recordTurn(turn("r", 2, { kind: "HISTORY_MUTATED", wastedUsd: 0.002, wastedTokens: 800 }));
    first.recordTurn(turn("r", 3, { model: "mystery-model", kind: "HISTORY_MUTATED", wastedUsd: null, diagnosis: { wastedTokens: undefined } }));
    first.close();
    const db = new DatabaseSync(dbPath);
    db.exec("UPDATE turns SET diagnosis_json = json_set(diagnosis_json, '$.wastedUsd', 0) WHERE turn_index = 3");
    db.close();
    const store = new KvStore(dbPath);
    cleanups.push(() => store.close());
    expect(store.getSessionTurnSummaries("r")[2].diagnosis.wastedUsd).toBeNull();
    const s = store.getSessionSummary("r")!;
    expect(s.totalWastedUsd).toBeNull();
    expect(s.knownWastedUsd).toBeCloseTo(0.002, 12);
  });
});
