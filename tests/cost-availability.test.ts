import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import { costStatusFor } from "../src/pricing.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import type { CacheBreakKind, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function memStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  return store;
}

const fullUsage = (prompt: number, read: number, output = 100): TokenUsage => ({
  inputTokens: prompt - read,
  cacheReadTokens: read,
  cacheWriteTokens: 0,
  outputTokens: output,
  totalPromptTokens: prompt,
  usageAvailable: true,
  reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true },
});

function turn(
  sessionId: string,
  turnIndex: number,
  opts: {
    provider?: ProviderKind;
    model?: string;
    usage?: TokenUsage;
    kind?: CacheBreakKind;
    costUsd?: number | null;
    wastedUsd?: number | null;
    wastedTokens?: number;
  } = {}
): Omit<TurnRecord, "id"> {
  const usage = opts.usage ?? fullUsage(10_000, turnIndex === 1 ? 0 : 9_000);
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
    usage,
    costUsd: opts.costUsd === undefined ? 1 : opts.costUsd,
    diagnosis: {
      kind: opts.kind ?? (turnIndex === 1 ? "FIRST_TURN" : "NONE"),
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "",
      wastedUsd: opts.wastedUsd === undefined ? 0 : opts.wastedUsd,
      wastedTokens: opts.wastedTokens ?? 0,
      cacheHitRate: usage.usageAvailable === false ? null : usage.cacheReadTokens / Math.max(1, usage.totalPromptTokens),
    },
    rawRequestBody: `{"messages":[{"role":"user","content":"${turnIndex}"}]}`,
  };
}

const unmeasured: TokenUsage = {
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 40,
  totalPromptTokens: 0,
  usageAvailable: false,
  reported: { prompt: false, cacheRead: false, cacheWrite: true, output: true },
};

describe("H3: per-turn cost status", () => {
  it("classifies priced, local, unpriced and unmeasured turns", () => {
    expect(costStatusFor("gpt-5.4", "openai", fullUsage(1_000, 0))).toBe("priced");
    expect(costStatusFor("qwen3.5-9b", "local-openai", fullUsage(1_000, 0))).toBe("local");
    expect(costStatusFor("qwen3.5-9b", "local-openai", unmeasured)).toBe("local");
    expect(costStatusFor("mystery-cloud-model-9", "openai", fullUsage(1_000, 0))).toBe("unpriced");
    expect(costStatusFor("gpt-5.4", "openai", unmeasured)).toBe("unmeasured");
    const noOutput = { ...fullUsage(1_000, 0), reported: { prompt: true, cacheRead: true, cacheWrite: true, output: false } };
    expect(costStatusFor("gpt-5.4", "openai", noOutput)).toBe("unmeasured");
  });

  it("an unknown cloud price is null, never $0, in the turn and its diagnosis", () => {
    const store = memStore();
    store.createSession({ id: "u", label: "unknown", healed: false });
    const rec = store.recordTurn(turn("u", 1, { model: "mystery-cloud-model-9", costUsd: 0 }));
    expect(rec.costUsd).toBeNull();
    expect(rec.costStatus).toBe("unpriced");
    const [t] = store.getSessionTurnSummaries("u");
    expect(t.costUsd).toBeNull();
    expect(t.costStatus).toBe("unpriced");
  });

  it("the diagnosis leaves an unknown-price loss in tokens and null dollars", () => {
    const prev = { ...turn("d", 1, { model: "mystery-cloud-model-9" }), id: 1 } as TurnRecord;
    const d = diagnoseCacheBreak({
      provider: "openai",
      prevTurn: prev,
      currBody: Buffer.from('{"messages":[{"role":"user","content":"changed"}]}'),
      currModel: "mystery-cloud-model-9",
      currTimestampMs: prev.timestampMs + 1_000,
      currUsage: fullUsage(10_000, 0),
    });
    expect(d.wastedTokens).toBe(10_000);
    expect(d.wastedUsd).toBeNull();
    expect(d.pricingKnown).toBe(false);
  });

  it("a genuinely free local model stays a real $0, labelled local", () => {
    const store = memStore();
    store.createSession({ id: "l", label: "local", healed: false });
    store.recordTurn(turn("l", 1, { provider: "local-openai", model: "qwen3.5-9b", costUsd: 0 }));
    store.recordTurn(turn("l", 2, { provider: "local-openai", model: "qwen3.5-9b", costUsd: 0 }));
    const [t] = store.getSessionTurnSummaries("l");
    expect(t.costUsd).toBe(0);
    expect(t.costStatus).toBe("local");
    const s = store.getSessionSummary("l")!;
    expect(s.knownCostUsd).toBe(0);
    expect(s.totalCostUsd).toBe(0);
    expect(s.localTurnCount).toBe(2);
    expect(s.pricedTurnCount).toBe(2);
    expect(s.unpricedTurnCount).toBe(0);
    expect(s.priceCoverage).toBe(1);
  });
});

describe("H3: session totals report known spend, unpriced turns and coverage", () => {
  it("mixed known and unknown prices: $X known + N unpriced, no authoritative total", () => {
    const store = memStore();
    store.createSession({ id: "m", label: "mixed", healed: false });
    store.recordTurn(turn("m", 1, { costUsd: 5 }));
    store.recordTurn(turn("m", 2, { costUsd: 3, kind: "HISTORY_MUTATED", wastedUsd: 0.5, wastedTokens: 9_000 }));
    store.recordTurn(turn("m", 3, { model: "mystery-cloud-model-9", costUsd: 0, kind: "HISTORY_MUTATED", wastedUsd: null, wastedTokens: 9_000 }));
    store.recordTurn(turn("m", 4, { usage: unmeasured, kind: "USAGE_UNAVAILABLE", costUsd: 0, wastedUsd: null }));
    const s = store.getSessionSummary("m")!;
    expect(s.knownCostUsd).toBeCloseTo(8, 10);
    expect(s.totalCostUsd).toBeNull();
    expect(s.pricedTurnCount).toBe(2);
    expect(s.unpricedTurnCount).toBe(2);
    expect(s.unpricedByReason).toEqual({ unpriced: 1, unmeasured: 1, legacy: 0 });
    expect(s.priceCoverage).toBeCloseTo(0.5, 10);
    expect(s.knownWastedUsd).toBeCloseTo(0.5, 10);
    expect(s.totalWastedUsd).toBeNull();
    expect(s.unpricedWasteTurnCount).toBe(1);
    expect(s.cacheReadCostUsd).not.toBeNull();
  });

  it("all-unmeasured session: no spend, no components, no hit rate, 0% coverage", () => {
    const store = memStore();
    store.createSession({ id: "n", label: "none", healed: false });
    store.recordTurn(turn("n", 1, { usage: unmeasured, kind: "USAGE_UNAVAILABLE", costUsd: 0, wastedUsd: null }));
    store.recordTurn(turn("n", 2, { usage: unmeasured, kind: "USAGE_UNAVAILABLE", costUsd: 0, wastedUsd: null }));
    const s = store.listSessions()[0];
    expect(s.knownCostUsd).toBeNull();
    expect(s.totalCostUsd).toBeNull();
    expect(s.cacheReadCostUsd).toBeNull();
    expect(s.cacheWriteCostUsd).toBeNull();
    expect(s.uncachedInputCostUsd).toBeNull();
    expect(s.knownWastedUsd).toBeNull();
    expect(s.pricedTurnCount).toBe(0);
    expect(s.unpricedTurnCount).toBe(2);
    expect(s.priceCoverage).toBe(0);
    expect(s.weightedCacheHitRate).toBeNull();
  });

  it("fully priced session keeps an exact total", () => {
    const store = memStore();
    store.createSession({ id: "p", label: "priced", healed: false });
    store.recordTurn(turn("p", 1, { costUsd: 0.25 }));
    store.recordTurn(turn("p", 2, { costUsd: 0.5 }));
    const s = store.getSessionSummary("p")!;
    expect(s.totalCostUsd).toBeCloseTo(0.75, 10);
    expect(s.knownCostUsd).toBeCloseTo(0.75, 10);
    expect(s.totalWastedUsd).toBe(0);
    expect(s.priceCoverage).toBe(1);
  });

  it("an empty session has no spend and no coverage", () => {
    const store = memStore();
    const created = store.createSession({ id: "e", label: "empty", healed: false });
    for (const s of [created, store.getSessionSummary("e")!]) {
      expect(s.knownCostUsd).toBeNull();
      expect(s.totalCostUsd).toBeNull();
      expect(s.priceCoverage).toBeNull();
      expect(s.unpricedTurnCount).toBe(0);
    }
  });
});

describe("H3: CLI and JSON presentation", () => {
  async function runCli(argv: string[]): Promise<string> {
    const { main } = await import("../src/cli.js");
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      await main(argv, {});
    } finally {
      console.log = orig;
    }
    return lines.join("\n");
  }

  function seedDb(): string {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-cost-cli-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "kv.db");
    const store = new KvStore(dbPath);
    store.createSession({ id: "mixed", label: "mixed run", healed: false, createdAtMs: 3 });
    store.recordTurn(turn("mixed", 1, { costUsd: 5 }));
    store.recordTurn(turn("mixed", 2, { costUsd: 3, kind: "HISTORY_MUTATED", wastedUsd: 0.5, wastedTokens: 9_000 }));
    store.recordTurn(turn("mixed", 3, { model: "mystery-cloud-model-9", kind: "HISTORY_MUTATED", wastedUsd: null, wastedTokens: 9_000 }));
    store.recordTurn(turn("mixed", 4, { usage: unmeasured, kind: "USAGE_UNAVAILABLE", wastedUsd: null }));
    store.createSession({ id: "local", label: "local run", healed: false, createdAtMs: 2 });
    store.recordTurn(turn("local", 1, { provider: "local-openai", model: "qwen3.5-9b", costUsd: 0 }));
    store.createSession({ id: "dark", label: "unknown run", healed: false, createdAtMs: 1 });
    store.recordTurn(turn("dark", 1, { model: "mystery-cloud-model-9" }));
    store.recordTurn(turn("dark", 2, { model: "mystery-cloud-model-9" }));
    store.close();
    return dbPath;
  }

  it("sessions text output never shows $0 for unknown prices", async () => {
    const db = seedDb();
    const out = await runCli(["sessions", "--db", db]);
    // The unmeasured turn's loss is unknown too, and wasteUnknownTurnCount counts it beside the unpriced miss.
    expect(out).toContain(
      "spend $8.0000 known + 2 unpriced turns | wasted -$0.5000 known + 1 unpriced miss + 1 turn unmeasured or unpriced (partial) | mixed run"
    );
    expect(out).toContain("spend $0.0000 (local)");
    expect(out).toContain("spend price unknown (2 turns)");
    expect(out).not.toMatch(/unknown run[\s\S]*\$0\.0000/);
  });

  it("sessions --json is schema 2 with known spend, unpriced counts and coverage", async () => {
    const db = seedDb();
    const payload = JSON.parse(await runCli(["sessions", "--json", "--db", db])) as {
      schemaVersion: number;
      sessions: Array<Record<string, unknown>>;
    };
    expect(payload.schemaVersion).toBe(2);
    const mixed = payload.sessions.find((s) => s.id === "mixed")!;
    expect(mixed).toMatchObject({
      knownCostUsd: 8,
      totalCostUsd: null,
      pricedTurnCount: 2,
      unpricedTurnCount: 2,
      priceCoverage: 0.5,
      unpricedByReason: { unpriced: 1, unmeasured: 1, legacy: 0 },
    });
    const dark = payload.sessions.find((s) => s.id === "dark")!;
    expect(dark).toMatchObject({ knownCostUsd: null, totalCostUsd: null, priceCoverage: 0, cacheReadCostUsd: null });
  });

  it("report text and JSON carry coverage and per-kind unpriced counts", async () => {
    const db = seedDb();
    const text = await runCli(["report", "mixed", "--db", db]);
    expect(text).toContain("Spend: $8.0000 known + 2 unpriced turns");
    expect(text).toContain("Priced: 2 of 4 turns (50%); unpriced: 1 without a verified rate, 1 with incomplete usage");
    expect(text).toContain("HISTORY_MUTATED: 2x (-$0.5000 known + 1 unpriced, 18,000 tok)");
    const json = JSON.parse(await runCli(["report", "mixed", "--json", "--db", db])) as {
      schemaVersion: number;
      breaksByKind: Record<string, { wastedUsd: number | null; unpricedTurns: number }>;
      turns: Array<{ costUsd: number | null; costStatus: string }>;
    };
    expect(json.schemaVersion).toBe(2);
    expect(json.breaksByKind.HISTORY_MUTATED).toMatchObject({ wastedUsd: 0.5, unpricedTurns: 1 });
    expect(json.turns.map((t) => [t.costStatus, t.costUsd])).toEqual([
      ["priced", 5],
      ["priced", 3],
      ["unpriced", null],
      ["unmeasured", null],
    ]);
  });

  it("the serve-mode turn line and exit summary say price unknown", async () => {
    const { formatExitSummary, formatTurnLine } = await import("../src/launcher/hud.js");
    const store = memStore();
    store.createSession({ id: "h", label: "hud", healed: false });
    store.recordTurn(turn("h", 1, { costUsd: 2 }));
    const unknown = store.recordTurn(turn("h", 2, { model: "mystery-cloud-model-9", kind: "HISTORY_MUTATED", wastedUsd: null, wastedTokens: 9_000 }));
    expect(formatTurnLine(unknown)).toContain("| price unknown |");
    const summary = formatExitSummary(store.getSessionTurns("h"), "ui");
    expect(summary).toContain("Spend: $2.0000 known + 1 unpriced turn | Wasted: $0.00 known + 1 unpriced miss");
    expect(summary).toContain("-> price unknown, re-read 9,000 tok");
  });
});

describe("M15: rows recorded before cost status are never a stand-in $0", () => {
  it("migrates a legacy database: cloud rows are repriced with the current table, local rows stay a real $0", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-legacy-cost-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "legacy.db");
    const db = new DatabaseSync(dbPath);
    // The 0.1.2 schema: no cost component columns, no cost status.
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, label TEXT NOT NULL, command TEXT, healed INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL);
      CREATE TABLE turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL,
        timestamp_ms INTEGER NOT NULL, provider TEXT NOT NULL, endpoint TEXT NOT NULL, model TEXT NOT NULL,
        status_code INTEGER NOT NULL, latency_ms INTEGER NOT NULL, healed INTEGER NOT NULL DEFAULT 0,
        heal_changes_json TEXT NOT NULL, usage_json TEXT NOT NULL, cost_usd REAL NOT NULL,
        cache_hit_rate REAL NOT NULL, wasted_usd REAL NOT NULL, break_kind TEXT NOT NULL,
        diagnosis_json TEXT NOT NULL, raw_request_body TEXT NOT NULL
      );
    `);
    db.prepare("INSERT INTO sessions VALUES ('old', 'old run', NULL, 0, 1)").run();
    const usage = JSON.stringify({ inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 });
    const insert = db.prepare(
      "INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms, healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body) VALUES ('old', ?, ?, ?, '/v1/x', ?, 200, 10, 0, '[]', ?, ?, 0.9, ?, ?, ?, '')"
    );
    insert.run(1, 1_000, "anthropic", "claude-sonnet-4-5", usage, 0.0123, 0, "FIRST_TURN",
      JSON.stringify({ kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0.9 }));
    insert.run(2, 2_000, "anthropic", "claude-sonnet-4-5", usage, 0.02, 0.004, "HISTORY_MUTATED",
      JSON.stringify({ kind: "HISTORY_MUTATED", byteOffset: 3, jsonPath: "$", prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0.004, wastedTokens: 1_000, cacheHitRate: 0.9 }));
    insert.run(3, 3_000, "local-openai", "qwen3.5-9b", usage, 0, 0, "NONE",
      JSON.stringify({ kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0.9 }));
    db.close();

    const store = new KvStore(dbPath);
    cleanups.push(() => store.close());
    const turns = store.getSessionTurnSummaries("old");
    // The 0.1.x figures (0.0123, 0.02, wasted 0.004) came from an older rate table and are never shown;
    // the rows are repriced with the current dated table (claude-sonnet-4-5: $3 in, $0.30 read, $15 out).
    const sonnetCost = (1_000 * 3 + 9_000 * 0.3 + 50 * 15) / 1e6;
    expect(turns.map((t) => t.costStatus)).toEqual(["priced", "priced", "local"]);
    expect(turns[0].costUsd).toBeCloseTo(sonnetCost, 12);
    expect(turns[1].costUsd).toBeCloseTo(sonnetCost, 12);
    expect(turns[1].diagnosis.wastedUsd).toBeCloseTo((1_000 * 2.7) / 1e6, 12);
    expect(turns[1].diagnosis.wastedTokens).toBe(1_000);
    expect(turns[2].costUsd).toBe(0);

    const s = store.getSessionSummary("old")!;
    expect(s.cacheReadCostUsd).toBeCloseTo((2 * 9_000 * 0.3) / 1e6, 12);
    expect(s.knownCostUsd).toBeCloseTo(2 * sonnetCost, 12);
    expect(s.totalCostUsd).toBeCloseTo(2 * sonnetCost, 12);
    expect(s.unpricedByReason).toEqual({ unpriced: 0, unmeasured: 0, legacy: 0 });
    expect(s.priceCoverage).toBe(1);
    expect(s.knownWastedUsd).toBeCloseTo((1_000 * 2.7) / 1e6, 12);
    expect(s.unpricedWasteTurnCount).toBe(0);

    // A new turn on the migrated database is priced normally.
    store.recordTurn(turn("old", 4, { provider: "anthropic", model: "claude-sonnet-4-5", costUsd: 0.03 }));
    expect(store.getSessionTurnSummaries("old")[3]).toMatchObject({ costStatus: "priced", costUsd: 0.03 });
  });
});
