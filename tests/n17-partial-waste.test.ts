import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { buildSessionReport, formatSessionWasted, main } from "../src/cli.js";
import { sessionRepaidText, sessionWastedLabel } from "../src/report/measure-labels.js";
import { buildShareModel, renderMarkdown } from "../src/report/share.js";
import type { CacheDiagnosis, TurnRecord } from "../src/types.js";

/**
 * N17: the loss to misses is a total only when every turn's loss is known. `totalWastedUsd` is
 * null when it is not (a failed or unmeasured generation, an unpriced miss), and then the known
 * dollars are a partial sum. The CLI's sessions/report lines, the UI tile, the masthead sentence
 * and the share report showed that partial sum as the total whenever no miss was "unpriced":
 * an authoritative `$0`, or `$0.50` without "known".
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

const PARTIAL_NOTE = "+ turns unmeasured or unpriced";
/** The same note on a store-backed summary, which counts the turns (wasteUnknownTurnCount). */
const COUNTED_NOTE = "+ 1 turn unmeasured or unpriced";

describe("N17: kvdiff sessions / report", () => {
  it("marks a known sum as partial when the session has no total", () => {
    expect(formatSessionWasted({ knownWastedUsd: 0, unpricedWasteTurnCount: 0, totalWastedUsd: null })).toBe(`$0.0000 known ${PARTIAL_NOTE} (partial)`);
    expect(formatSessionWasted({ knownWastedUsd: 0.5, unpricedWasteTurnCount: 0, totalWastedUsd: null })).toBe(`-$0.5000 known ${PARTIAL_NOTE} (partial)`);
  });

  it("keeps the plain figure for a complete total and the unpriced-miss wording", () => {
    expect(formatSessionWasted({ knownWastedUsd: 0, unpricedWasteTurnCount: 0, totalWastedUsd: 0 })).toBe("$0.0000");
    expect(formatSessionWasted({ knownWastedUsd: 0.5, unpricedWasteTurnCount: 0, totalWastedUsd: 0.5 })).toBe("-$0.5000");
    expect(formatSessionWasted({ knownWastedUsd: 0.5, unpricedWasteTurnCount: 2, totalWastedUsd: null })).toBe("-$0.5000 known + 2 unpriced misses");
    expect(formatSessionWasted({ knownWastedUsd: null, unpricedWasteTurnCount: 1, totalWastedUsd: null })).toBe("price unknown (1 miss)");
    expect(formatSessionWasted({ knownWastedUsd: null, unpricedWasteTurnCount: 0, totalWastedUsd: null })).toBe("n/a");
  });
});

describe("N17: the UI tile and the share report label", () => {
  const label = (knownWastedUsd: number | null, totalWastedUsd: number | null, unpricedWasteTurnCount = 0, totalWastedTokens = 0) =>
    sessionWastedLabel({ knownWastedUsd, totalWastedUsd, unpricedWasteTurnCount, totalWastedTokens });

  it("never shows a partial sum as the total", () => {
    expect(label(0, null)).toEqual({ value: "$0 known", unpricedNote: PARTIAL_NOTE, tone: "plain" });
    expect(label(0.5, null)).toEqual({ value: "$0.5000 known", unpricedNote: PARTIAL_NOTE, tone: "plain" });
    // tokens were re-read at a known $0 (local inference) and another turn has no figure
    expect(label(0, null, 0, 18_000)).toEqual({ value: "18,000 tok", unpricedNote: PARTIAL_NOTE, tone: "plain" });
  });

  it("keeps the complete total and the unpriced-miss notes", () => {
    expect(label(0, 0)).toEqual({ value: "$0", unpricedNote: null, tone: "plain" });
    expect(label(0.5, 0.5)).toEqual({ value: "$0.5000", unpricedNote: null, tone: "plain" });
    expect(label(0.5, null, 1)).toEqual({ value: "$0.5000 known", unpricedNote: "+ 1 unpriced miss", tone: "plain" });
    expect(label(0, null, 2)).toEqual({ value: "$0 known", unpricedNote: "+ 2 unpriced misses", tone: "plain" });
    expect(label(null, null, 2, 18_000)).toEqual({ value: "18,000 tok", unpricedNote: "price unknown for 2 misses", tone: "plain" });
    expect(label(null, null)).toEqual({ value: "n/a", unpricedNote: "No turn has a known loss figure", tone: "muted" });
  });

  it("the masthead sentence says known when the sum is partial", () => {
    expect(sessionRepaidText({ knownWastedUsd: 0.5, totalWastedUsd: 0.5 })).toBe("$0.5000 re-paid on misses");
    expect(sessionRepaidText({ knownWastedUsd: 0.5, totalWastedUsd: null })).toBe("$0.5000 known re-paid on misses");
    expect(sessionRepaidText({ knownWastedUsd: 0, totalWastedUsd: null })).toBeNull();
    expect(sessionRepaidText({ knownWastedUsd: null, totalWastedUsd: null })).toBeNull();
  });
});

// ---- the reviewer's sessions, through the store ----

function diag(kind: CacheDiagnosis["kind"], extra: Partial<CacheDiagnosis> = {}): CacheDiagnosis {
  return { kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: kind, wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9, ...extra };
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

/** Turn 1 priced with no loss (or `firstLoss`), turn 2 with no usage at all: its loss is unknown. */
function seed(dbPath: string, firstLoss = 0): KvStore {
  const store = new KvStore(dbPath);
  store.createSession({ id: "s", label: "agent", healed: false });
  store.recordTurn(record(1, diag(firstLoss > 0 ? "TOOL_REORDER" : "FIRST_TURN", { wastedUsd: firstLoss, wastedTokens: firstLoss > 0 ? 9000 : 0, cacheHitRate: 0 })));
  store.recordTurn(
    record(2, diag("USAGE_UNAVAILABLE", { wastedUsd: null, wastedTokens: undefined, cacheHitRate: null }), {
      usage: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalPromptTokens: 0, usageAvailable: false },
      costUsd: null,
    })
  );
  return store;
}

describe("N17: a session whose second turn was not measured", () => {
  it("the store reports no total, and no surface prints the known sum as one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-n17-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    for (const [name, firstLoss, shown] of [
      ["zero", 0, "$0.0000"],
      ["half", 0.5, "-$0.5000"],
    ] as const) {
      const db = join(dir, `${name}.db`);
      const store = seed(db, firstLoss);
      const summary = store.getSessionSummary("s")!;
      expect(summary.totalWastedUsd).toBeNull();
      expect(summary.knownWastedUsd).toBe(firstLoss);
      expect(summary.unpricedWasteTurnCount).toBe(0);
      // The store counts the turn whose loss is unknown, so every surface names it.
      expect(summary.wasteUnknownTurnCount).toBe(1);

      expect(sessionWastedLabel(summary).unpricedNote).toBe(COUNTED_NOTE);
      expect(sessionWastedLabel(summary).value).toMatch(/ known$| tok$/);
      const share = renderMarkdown(buildShareModel(buildSessionReport(store, "s")!, { includeExcerpts: false, version: "9.9.9" }));
      expect(share).toMatch(/\| Lost to misses \| \*\*[^|]*(known|tok)\*\* \+ 1 turn unmeasured or unpriced \|/);

      store.close();
      const lines: string[] = [];
      const print = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(String(line)));
      await main(["sessions", "--db", db], { KVDIFF_HOME: dir });
      await main(["report", "--db", db], { KVDIFF_HOME: dir });
      print.mockRestore();
      const wasted = lines.filter((l) => /wasted:? /i.test(l));
      expect(wasted, lines.join("\n")).toHaveLength(2);
      for (const line of wasted) expect(line).toContain(`${shown} known ${COUNTED_NOTE} (partial)`);
    }
  });
});
