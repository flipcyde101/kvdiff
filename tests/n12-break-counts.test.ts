import { afterEach, describe, expect, it, vi } from "vitest";
import { KvStore } from "../src/store.js";
import { buildSessionReport, main } from "../src/cli.js";
import { isBreakTurn, lossIsHot } from "../ui/src/labels.js";
import type { CacheDiagnosis, TurnRecord } from "../src/types.js";
import { confirmed, turn as uiTurn } from "./helpers/field-fixtures.js";

/**
 * N12: one definition of a break everywhere. The session's `breakCount` leaves out context
 * compactions (expected) and generations that did not complete (their counters can be partial).
 * The report's per-kind list and the UI's break rows counted both, so one session showed two
 * different numbers of breaks.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

function diag(kind: CacheDiagnosis["kind"], extra: Partial<CacheDiagnosis> = {}): CacheDiagnosis {
  return { kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: kind, wastedUsd: 0, cacheHitRate: 0.9, ...extra };
}

function record(turnIndex: number, d: CacheDiagnosis, extra: Partial<TurnRecord> = {}): Omit<TurnRecord, "id"> {
  return {
    sessionId: "s",
    turnIndex,
    timestampMs: Date.UTC(2026, 11, 18, 9, turnIndex),
    provider: "anthropic",
    endpoint: "/v1/messages",
    model: "claude-sonnet-4-5",
    statusCode: 200,
    latencyMs: 100,
    healed: false,
    healChanges: [],
    usage: { inputTokens: 9000, cacheReadTokens: 1000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 },
    costUsd: 0.03,
    diagnosis: d,
    rawRequestBody: "{}",
    ...extra,
  };
}

/** One real break, one compaction, one break-shaped provider error, one break-shaped cut stream. */
function seed(dbPath = ":memory:"): KvStore {
  const store = new KvStore(dbPath);
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "agent", healed: false });
  store.recordTurn(record(1, diag("FIRST_TURN", { cacheHitRate: 0 })));
  store.recordTurn(record(2, diag("TOOL_REORDER", { wastedUsd: 0.04, wastedTokens: 9000, cacheHitRate: 0.1 })));
  store.recordTurn(record(3, diag("COMPACTED", { wastedUsd: 0.02, wastedTokens: 6500, cacheHitRate: 0.3, compaction: confirmed })));
  store.recordTurn(
    record(4, diag("HISTORY_MUTATED", { wastedUsd: 0.05, wastedTokens: 8000, cacheHitRate: 0.1 }), { statusCode: 529, generationStatus: "provider_error" })
  );
  store.recordTurn(
    record(5, diag("TOOL_REORDER", { wastedUsd: 0.06, wastedTokens: 7000, cacheHitRate: 0.1 }), { generationStatus: "unterminated" })
  );
  return store;
}

describe("N12: the report's per-kind list counts what breakCount counts", () => {
  it("leaves out compactions and incomplete generations", () => {
    const report = buildSessionReport(seed(), "s")!;
    expect(report.session.breakCount).toBe(1);
    expect(report.session.compactionCount).toBe(1);
    expect(Object.keys(report.breaksByKind)).toEqual(["TOOL_REORDER"]);
    expect(report.breaksByKind.TOOL_REORDER).toMatchObject({ count: 1, wastedUsd: 0.04, wastedTokens: 9000 });
    const listed = Object.values(report.breaksByKind).reduce((n, b) => n + b.count, 0);
    expect(listed).toBe(report.session.breakCount);
    // Every turn is still in the report, with its status, for anyone who wants the detail.
    expect(report.turns.map((t) => t.generationStatus)).toEqual(["complete", "complete", "complete", "provider_error", "unterminated"]);
  });

  it("the text report lists one break and names the compaction apart from it", async () => {
    const store = seed();
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    const turns = store.getSessionTurnSummaries("s");
    expect(turns).toHaveLength(5);
    // Same database through the CLI: an in-memory store cannot be reopened, so print from a file.
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-n12-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "k.db");
    seed(dbPath).close();
    cleanups.pop(); // that store is closed already
    await main(["report", "s", "--db", dbPath], {}, {});
    const text = out.join("\n");
    expect(text).toMatch(/Breaks: 1\b/);
    expect(text).toMatch(/- TOOL_REORDER: 1x/);
    expect(text).not.toMatch(/- COMPACTED/);
    expect(text).not.toMatch(/- HISTORY_MUTATED/);
    expect(text).toMatch(/1 context compaction \(expected/);
    expect(text).toMatch(/2 incomplete generations/);
  });
});

describe("N12: the UI's break rows are the session's breaks", () => {
  it("an incomplete generation is not a break, whatever its diagnosis says", () => {
    expect(isBreakTurn(uiTurn(2))).toBe(true);
    expect(isBreakTurn(uiTurn(2, {}, { generationStatus: "complete" }))).toBe(true);
    expect(isBreakTurn(uiTurn(2, {}, { generationStatus: "provider_error" }))).toBe(false);
    expect(isBreakTurn(uiTurn(2, {}, { generationStatus: "unterminated" }))).toBe(false);
    expect(isBreakTurn(uiTurn(2, { kind: "COMPACTED" }))).toBe(false);
  });

  it("the loss figure is highlighted only for a complete generation that is not a compaction", () => {
    expect(lossIsHot(uiTurn(2))).toBe(true);
    expect(lossIsHot(uiTurn(2, { wastedUsd: null, wastedTokens: 4000 }))).toBe(true);
    expect(lossIsHot(uiTurn(2, { wastedUsd: 0, wastedTokens: 0 }))).toBe(false);
    expect(lossIsHot(uiTurn(2, {}, { generationStatus: "provider_error" }))).toBe(false);
    expect(lossIsHot(uiTurn(2, {}, { generationStatus: "unterminated" }))).toBe(false);
    expect(lossIsHot(uiTurn(2, { kind: "COMPACTED", compaction: confirmed }))).toBe(false);
  });
});
