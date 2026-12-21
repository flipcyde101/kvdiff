import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { buildSessionReport, formatSessionWasted, main } from "../src/cli.js";
import { sessionWastedLabel } from "../src/report/measure-labels.js";
import { sessionWastedLabel as uiSessionWastedLabel } from "../ui/src/labels.js";
import { buildShareModel, renderMarkdown } from "../src/report/share.js";
import type { CacheDiagnosis, TurnRecord } from "../src/types.js";

/**
 * wasteUnknownTurnCount: the turns whose loss to misses cannot be measured (a failed or unmeasured
 * generation, a response without usage, an unpriced miss). The store computed it to decide that a
 * known loss is not the total, and dropped it, so the report and the UI could say only "+ turns
 * unmeasured or unpriced" without a number. It is now on the session summary, in the share model,
 * and in the partial-loss wording wherever the count is known.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

function diag(kind: CacheDiagnosis["kind"], over: Partial<CacheDiagnosis>): CacheDiagnosis {
  return {
    kind, summary: kind, jsonPath: null, byteOffset: null, prevSnippet: null, currSnippet: null, wastedTokens: 0,
    wastedUsd: 0, wastedMs: 0, cacheHitRate: 1, ...over,
  } as CacheDiagnosis;
}

function record(turnIndex: number, diagnosis: CacheDiagnosis, over: Partial<TurnRecord> = {}): Omit<TurnRecord, "id"> {
  return {
    sessionId: "s", turnIndex, timestampMs: 1_767_400_000_000 + turnIndex * 1000, provider: "anthropic", endpoint: "/v1/messages",
    model: "claude-sonnet-4-5", statusCode: 200, latencyMs: 100, healed: false, healChanges: [],
    usage: { inputTokens: 100, cacheReadTokens: 9000, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: 9100,
      reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true } },
    costUsd: 0.01, diagnosis, rawRequestBody: "{}", ...over,
  } as Omit<TurnRecord, "id">;
}

const noUsage = {
  usage: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalPromptTokens: 0, usageAvailable: false },
  costUsd: null,
} as Partial<TurnRecord>;

/** Turn 1 with a known loss, then `unmeasured` turns without usage: their loss is unknown. */
function seed(dbPath: string, unmeasured: number): KvStore {
  const store = new KvStore(dbPath);
  store.createSession({ id: "s", label: "agent", healed: false });
  store.recordTurn(record(1, diag("TOOL_REORDER", { wastedUsd: 0.5, wastedTokens: 9000, cacheHitRate: 0 })) as TurnRecord);
  for (let i = 0; i < unmeasured; i++) {
    store.recordTurn(record(2 + i, diag("USAGE_UNAVAILABLE", { wastedUsd: null, wastedTokens: undefined, cacheHitRate: null }), noUsage) as TurnRecord);
  }
  return store;
}

describe("wasteUnknownTurnCount", () => {
  it("is on the session summary, 0 when every loss is known", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-wu-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const known = seed(join(dir, "known.db"), 0);
    cleanups.push(() => known.close());
    expect(known.getSessionSummary("s")!.wasteUnknownTurnCount).toBe(0);
    expect(known.getSessionSummary("s")!.totalWastedUsd).toBe(0.5);

    const partial = seed(join(dir, "partial.db"), 2);
    cleanups.push(() => partial.close());
    const s = partial.getSessionSummary("s")!;
    expect(s.wasteUnknownTurnCount).toBe(2);
    expect(s.totalWastedUsd).toBeNull();
    expect(partial.listSessions()[0].wasteUnknownTurnCount).toBe(2);
  });

  it("an empty session counts none", () => {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    store.createSession({ id: "e", label: "empty", healed: false });
    expect(store.getSessionSummary("e")!.wasteUnknownTurnCount).toBe(0);
  });

  it("the share model, the share report, the UI tile and the CLI line give the number", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-wu-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = join(dir, "partial.db");
    const store = seed(db, 2);
    cleanups.push(() => {
      try {
        store.close();
      } catch {
        // already closed below
      }
    });
    const summary = store.getSessionSummary("s")!;

    expect(sessionWastedLabel(summary)).toEqual({ value: "$0.5000 known", unpricedNote: "+ 2 turns unmeasured or unpriced", tone: "plain" });
    expect(uiSessionWastedLabel(summary).unpricedNote).toBe("+ 2 turns unmeasured or unpriced");
    expect(formatSessionWasted(summary)).toBe("-$0.5000 known + 2 turns unmeasured or unpriced (partial)");

    const model = buildShareModel(buildSessionReport(store, "s")!, { includeExcerpts: false, version: "9.9.9" });
    expect(model.wasteUnknownTurnCount).toBe(2);
    expect(renderMarkdown(model)).toContain("| Lost to misses | **\\$0.5000 known** + 2 turns unmeasured or unpriced |");

    store.close();
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(String(line)));
    await main(["report", "--db", db, "--json"], { KVDIFF_HOME: dir });
    const payload = JSON.parse(lines.join("\n"));
    expect(payload.session.wasteUnknownTurnCount).toBe(2);
  });

  it("names one turn in the singular, and keeps the unpriced-miss wording beside it", () => {
    const base = { knownWastedUsd: 0.5, totalWastedUsd: null, totalWastedTokens: 9000 };
    expect(sessionWastedLabel({ ...base, unpricedWasteTurnCount: 0, wasteUnknownTurnCount: 1 }).unpricedNote).toBe("+ 1 turn unmeasured or unpriced");
    expect(formatSessionWasted({ ...base, unpricedWasteTurnCount: 0, wasteUnknownTurnCount: 1 })).toBe("-$0.5000 known + 1 turn unmeasured or unpriced (partial)");
    // Two unpriced misses and one more turn without a figure.
    expect(sessionWastedLabel({ ...base, unpricedWasteTurnCount: 2, wasteUnknownTurnCount: 3 }).unpricedNote).toBe(
      "+ 2 unpriced misses + 1 turn unmeasured or unpriced"
    );
    expect(formatSessionWasted({ ...base, unpricedWasteTurnCount: 2, wasteUnknownTurnCount: 3 })).toBe(
      "-$0.5000 known + 2 unpriced misses + 1 turn unmeasured or unpriced (partial)"
    );
    // Only unpriced misses: unchanged.
    expect(sessionWastedLabel({ ...base, unpricedWasteTurnCount: 2, wasteUnknownTurnCount: 2 }).unpricedNote).toBe("+ 2 unpriced misses");
    // A summary without the count (built before it existed) keeps the wording without a number.
    expect(sessionWastedLabel({ ...base, unpricedWasteTurnCount: 0 }).unpricedNote).toBe("+ turns unmeasured or unpriced");
  });
});
