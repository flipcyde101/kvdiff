import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { buildSessionReport, formatNotBreakLines } from "../src/cli.js";
import { formatExitSummary, formatTurnLine } from "../src/launcher/hud.js";
import { possibleCompactionsText, turnList } from "../src/report/measure-labels.js";
import { buildShareModel, renderMarkdown } from "../src/report/share.js";
import { renderHtml } from "../src/report/share-html.js";
import { turnLossLabel } from "../ui/src/labels.js";
import type { CacheDiagnosis, CompactionFacts, TurnRecord } from "../src/types.js";
import { possible, turn } from "./helpers/field-fixtures.js";

/**
 * A compaction is usually recorded as a possible one: a note on a turn of another kind, because a
 * provider's token counts rarely show that the kept part was served from cache. The UI tags such a
 * turn. The terminal and the reports never named it, so a run that compacted showed "1 turn
 * unmeasured" and nothing that said why; and the inspector called the uncounted loss "none".
 */

/** An agent's own compaction whose cache service could not be shown: nothing counted, loss unmeasured. */
const unmeasured: CompactionFacts = { ...possible, evidenceGaps: [] };
const noted = (turnIndex: number, d: Partial<CacheDiagnosis> = {}) =>
  turn(turnIndex, { kind: "NONE", byteOffset: null, jsonPath: null, wastedUsd: null, wastedTokens: 0, cacheHitRate: 0.85, compaction: unmeasured, ...d });
const hit = (turnIndex: number) => turn(turnIndex, { kind: "NONE", byteOffset: null, jsonPath: null, wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.97 });
const NOT_CONFIRMED = "not confirmed, so not counted as an expected re-cache";

describe("naming turns", () => {
  it("lists turn numbers, and counts the rest past eight", () => {
    expect(turnList([5])).toBe("turn 5");
    expect(turnList([5, 9])).toBe("turns 5, 9");
    expect(turnList([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])).toBe("turns 1, 2, 3, 4, 5, 6, 7, 8 and 3 more");
  });

  it("says what a possible compaction is not", () => {
    expect(possibleCompactionsText([5])).toBe(`turn 5 (${NOT_CONFIRMED})`);
    expect(possibleCompactionsText([5, 9])).toBe(`turns 5, 9 (${NOT_CONFIRMED})`);
  });
});

describe("UI: a loss that was not measured is not none", () => {
  it("a possible compaction with nothing counted reads unknown", () => {
    expect(turnLossLabel(noted(5))).toBe("unknown");
    // A request with no other comparison that may continue an earlier turn (possible predecessor).
    expect(turnLossLabel(noted(5, { kind: "FIRST_TURN", cacheHitRate: 0, compaction: { ...possible, evidenceGaps: ["baseline_not_proven"] } }))).toBe("unknown");
  });

  it("a measured zero stays none, with or without the note", () => {
    expect(turnLossLabel(noted(5, { wastedUsd: 0 }))).toBe("none");
    expect(turnLossLabel(hit(2))).toBe("none");
    // Without a note the recorded zero re-read count is the measurement, as before.
    expect(turnLossLabel(turn(2, { kind: "NONE", wastedUsd: null, wastedTokens: 0 }))).toBe("none");
  });

  it("a counted miss with the note keeps its figure", () => {
    expect(turnLossLabel(turn(7, { kind: "HISTORY_MUTATED", wastedUsd: 0.02, wastedTokens: 4000, compaction: possible }))).toBe("$0.0200");
  });
});

describe("terminal: a possible compaction is named", () => {
  it("on the turn's live line", () => {
    expect(formatTurnLine(noted(5))).toBe(
      "[kvdiff] Turn #5 (anthropic/claude-sonnet-5-5) | Hit 85% | $0.0100 | possible compaction (12 → 4 messages, not confirmed)"
    );
    expect(formatTurnLine(hit(2))).not.toContain("compaction");
  });

  it("next to the break when its miss is counted", () => {
    const line = formatTurnLine(turn(7, { kind: "HISTORY_MUTATED", wastedUsd: 0.02, wastedTokens: 4000, compaction: possible }));
    expect(line).toContain("| possible compaction (12 → 4 messages, not confirmed) ⚠ HISTORY_MUTATED at $.messages[3].content");
  });

  it("on an incomplete generation, whose request shows it all the same", () => {
    const line = formatTurnLine({ ...noted(4), generationStatus: "provider_error" });
    expect(line).toContain("generation provider_error (not measured) | possible compaction (12 → 4 messages, not confirmed)");
  });

  it("in the exit summary", () => {
    const first = turn(1, { kind: "FIRST_TURN", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0 });
    const summary = formatExitSummary([first, hit(2), noted(5), noted(9)], "kvdiff ui");
    expect(summary).toContain(`[kvdiff] Possible compactions: 2 (turns 5, 9: ${NOT_CONFIRMED})`);
    expect(formatExitSummary([first, hit(2)], "kvdiff ui")).not.toContain("ossible compaction");
  });
});

describe("reports: a possible compaction is named", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
  });

  function record(turnIndex: number, diagnosis: Partial<CacheDiagnosis>): Omit<TurnRecord, "id"> {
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
      usage: { inputTokens: 100, cacheReadTokens: 17_000, cacheWriteTokens: 3000, outputTokens: 50, totalPromptTokens: 20_100 },
      costUsd: 0.03,
      diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.85, ...diagnosis },
      rawRequestBody: "{}",
    };
  }

  function stored(withCompaction: boolean) {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    store.createSession({ id: "s", label: "agent", healed: false });
    store.recordTurn(record(1, { kind: "FIRST_TURN", cacheHitRate: 0 }));
    store.recordTurn(record(2, {}));
    store.recordTurn(record(3, withCompaction ? { wastedUsd: null, compaction: unmeasured } : {}));
    return buildSessionReport(store, "s")!;
  }

  it("in the text report", () => {
    expect(formatNotBreakLines(stored(true))).toEqual([`  1 possible context compaction (turn 3: ${NOT_CONFIRMED})`]);
    expect(formatNotBreakLines(stored(false))).toEqual([]);
  });

  it("in the share report, by turn number only", () => {
    const model = (withCompaction: boolean) => {
      const { session, turns } = stored(withCompaction);
      return buildShareModel({ session, turns }, { includeExcerpts: false, version: "9.9.9" });
    };
    expect(model(true).possibleCompactionTurns).toEqual([3]);
    expect(renderMarkdown(model(true))).toContain(`| Possible compactions | turn 3 (${NOT_CONFIRMED}) |`);
    expect(renderHtml(model(true))).toContain(`<p class="note">Possible compactions: turn 3 (${NOT_CONFIRMED}).</p>`);
    expect(model(false).possibleCompactionTurns).toEqual([]);
    expect(renderMarkdown(model(false))).not.toContain("Possible compactions");
    expect(renderHtml(model(false))).not.toContain("Possible compactions");
  });
});
