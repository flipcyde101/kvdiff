import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { buildSessionReport, formatNotBreakLines } from "../src/cli.js";
import { formatExitSummary, formatTurnLine } from "../src/launcher/hud.js";
import { recacheIsUpperBound, sessionRecacheIsUpperBound } from "../src/report/measure-labels.js";
import { buildShareModel, renderMarkdown } from "../src/report/share.js";
import { compactionFigures, compactionRecacheLabel, costLabel, costLabelSpoken, turnLossLabel } from "../ui/src/labels.js";
import type { CacheDiagnosis, CompactionFacts, SessionSummary, TurnRecord } from "../src/types.js";
import { confirmed, turn } from "./helpers/field-fixtures.js";

/**
 * When new items follow a compaction's summary (the next request, restored files), the provider
 * reports one uncached count for all of them, so the compaction's own re-cache is at most that
 * count: its facts carry attribution "upper_bound", and the session counts such compactions in
 * compactionRecacheUpperBoundCount. The diagnosis says "at most"; every figure shown beside it has
 * to say so too, never an exact amount.
 *
 * The values are spread in as a stored row carries them (parsed JSON), so the tests read the same
 * with and without the fields in this build's types.
 */
const asStored = <T>(json: string): Partial<T> => JSON.parse(json) as Partial<T>;
const UPPER_BOUND = asStored<CompactionFacts>('{"attribution":"upper_bound"}');
const exact: CompactionFacts = { ...confirmed, uncachedTokens: 4800, rewrittenTokens: 4800, recacheUsd: 0.0164 };
const bounded: CompactionFacts = { ...exact, ...UPPER_BOUND };
const compacted = (compaction: CompactionFacts, d: Partial<CacheDiagnosis> = {}) =>
  turn(17, { kind: "COMPACTED", wastedUsd: compaction.recacheUsd, wastedTokens: compaction.rewrittenTokens, cacheHitRate: 0.94, compaction, ...d });

describe("which re-cache figures are upper bounds", () => {
  it("a compaction's own, by its attribution", () => {
    expect(recacheIsUpperBound(bounded)).toBe(true);
    expect(recacheIsUpperBound(exact)).toBe(false);
    expect(recacheIsUpperBound({ ...exact, attribution: "estimated" })).toBe(false);
    expect(recacheIsUpperBound(undefined)).toBe(false);
  });

  it("a session's totals, when at least one of its compactions reports a bound", () => {
    expect(sessionRecacheIsUpperBound(asStored<SessionSummary>('{"compactionRecacheUpperBoundCount":1}'))).toBe(true);
    expect(sessionRecacheIsUpperBound(asStored<SessionSummary>('{"compactionRecacheUpperBoundCount":0}'))).toBe(false);
    // A summary from a build without the field, and a value that is not a count.
    expect(sessionRecacheIsUpperBound({})).toBe(false);
    expect(sessionRecacheIsUpperBound(asStored<SessionSummary>('{"compactionRecacheUpperBoundCount":"1"}'))).toBe(false);
  });
});

describe("the UI shows a bounded re-cache as at most", () => {
  const cost = (c: CompactionFacts) => compactionFigures(c).find((f) => f.label === "One-time cost")?.value;

  it("in the inspector's compaction figures", () => {
    expect(cost(bounded)).toBe("at most $0.0164");
    expect(cost(exact)).toBe("$0.0164");
    expect(cost({ ...bounded, recacheUsd: null })).toBe("Price unknown");
    // What was observed is not a bound: these tokens were not read from cache.
    expect(compactionFigures(bounded).find((f) => f.label === "Not cached")?.value).toBe("4,800 tok");
  });

  it("in the inspector's one-time re-cache figure", () => {
    expect(turnLossLabel(compacted(bounded))).toBe("at most $0.0164");
    expect(turnLossLabel(compacted(exact))).toBe("$0.0164");
    expect(turnLossLabel(compacted({ ...bounded, recacheUsd: null }))).toBe("at most 4,800 tok · price unknown");
  });

  it("in the turn list, short in the one-line cell and in words in the turn's accessible name", () => {
    expect(costLabel(compacted(bounded))).toBe("≤ $0.0164 re-cache");
    expect(costLabelSpoken(compacted(bounded))).toBe("at most $0.0164 re-cache");
    expect(costLabel(compacted(exact))).toBe("$0.0164 re-cache");
    expect(costLabelSpoken(compacted(exact))).toBe("$0.0164 re-cache");
    // A local model: $0, so the tokens are the figure.
    expect(costLabel(compacted({ ...bounded, recacheUsd: 0 }))).toBe("≤ 4,800 tok re-cache");
    // The accessible name keeps saying "about" for a figure from an incomplete generation.
    const cut = turn(4, { kind: "HISTORY_MUTATED", wastedUsd: 0.01, wastedTokens: 4000 }, { generationStatus: "provider_error" });
    expect(costLabel(cut)).toBe("~$0.0100 lost");
    expect(costLabelSpoken(cut)).toBe("about $0.0100 lost");
  });

  it("in the session's re-cache note", () => {
    const session = { compactionCount: 1, compactionRecacheUsd: 0.0164, compactionRecacheTokens: 4800 };
    const boundedSession = { ...session, ...asStored<SessionSummary>('{"compactionRecacheUpperBoundCount":1}') };
    expect(compactionRecacheLabel(boundedSession)).toBe("+ at most $0.0164 compaction re-cache (expected)");
    expect(compactionRecacheLabel(session)).toBe("+ $0.0164 compaction re-cache (expected)");
    expect(compactionRecacheLabel({ ...boundedSession, compactionRecacheUsd: 0 })).toBe("+ at most 4,800 tok compaction re-cache (expected)");
    expect(compactionRecacheLabel({ ...boundedSession, compactionRecacheUsd: null })).toBe("+ unknown compaction re-cache (expected)");
  });
});

describe("the terminal shows a bounded re-cache as at most", () => {
  it("on the live line of the turn", () => {
    expect(formatTurnLine(compacted(bounded))).toContain("one-time re-cache at most 4,800 tok ($0.0164), expected");
    expect(formatTurnLine(compacted(exact))).toContain("one-time re-cache 4,800 tok ($0.0164), expected");
  });

  it("in the exit summary", () => {
    const first = turn(1, { kind: "FIRST_TURN", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0 });
    expect(formatExitSummary([first, compacted(bounded)], "kvdiff ui")).toContain("Compactions: 1 (expected one-time re-cache of at most 4,800 tokens;");
    expect(formatExitSummary([first, compacted(exact)], "kvdiff ui")).toContain("Compactions: 1 (expected one-time re-cache of 4,800 tokens;");
    // One bounded compaction makes the sum a bound.
    expect(formatExitSummary([first, compacted(exact), { ...compacted(bounded), turnIndex: 30 }], "kvdiff ui")).toContain(
      "Compactions: 2 (expected one-time re-cache of at most 9,600 tokens;"
    );
  });
});

describe("the reports show a bounded re-cache as at most", () => {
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
      usage: { inputTokens: 160, cacheReadTokens: 78_000, cacheWriteTokens: 4640, outputTokens: 50, totalPromptTokens: 82_800 },
      costUsd: 0.03,
      diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.94, ...diagnosis },
      rawRequestBody: "{}",
    };
  }

  /** A stored session with one compaction, and the session summary as a store that counts bounds returns it. */
  function stored(compaction: CompactionFacts) {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    store.createSession({ id: "s", label: "agent", healed: false });
    store.recordTurn(record(1, { kind: "FIRST_TURN", cacheHitRate: 0 }));
    store.recordTurn(record(2, { kind: "COMPACTED", wastedUsd: compaction.recacheUsd, wastedTokens: compaction.rewrittenTokens, compaction }));
    const report = buildSessionReport(store, "s")!;
    const boundCount = recacheIsUpperBound(report.turns[1].diagnosis.compaction) ? 1 : 0;
    const session = { ...report.session, ...asStored<SessionSummary>(`{"compactionRecacheUpperBoundCount":${boundCount}}`) };
    return { ...report, session };
  }

  it("keeps the attribution of a stored compaction", () => {
    expect(recacheIsUpperBound(stored(bounded).turns[1].diagnosis.compaction)).toBe(true);
    expect(recacheIsUpperBound(stored(exact).turns[1].diagnosis.compaction)).toBe(false);
  });

  it("in the text report", () => {
    expect(formatNotBreakLines(stored(bounded))).toEqual([
      "  1 context compaction (expected, not a break; one-time re-cache at most $0.0164, 4,800 tok)",
    ]);
    expect(formatNotBreakLines(stored(exact))).toEqual(["  1 context compaction (expected, not a break; one-time re-cache $0.0164, 4,800 tok)"]);
  });

  it("in the share report", () => {
    const model = (c: CompactionFacts) => {
      const { session, turns } = stored(c);
      return buildShareModel({ session, turns }, { includeExcerpts: false, version: "9.9.9" });
    };
    expect(model(bounded).compactionRecache).toBe("at most $0.0164");
    expect(model(exact).compactionRecache).toBe("$0.0164");
    expect(renderMarkdown(model(bounded))).toContain("| Compaction re-cache | at most \\$0.0164 (expected, not counted in Lost to misses) |");
  });
});
