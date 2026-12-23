import { describe, expect, it } from "vitest";
import { inspectorLocation } from "../ui/src/labels.js";
import { buildShareModel, renderHtml, renderMarkdown } from "../src/report/share.js";
import type { SessionSummary, TurnSummary } from "../src/types.js";
import { compactedSession as session, openAiTurn as turn } from "./helpers/share-fixtures.js";

const build = (s: SessionSummary, turns: TurnSummary[]) =>
  buildShareModel({ session: s, turns }, { includeExcerpts: false, version: "9.9.9" });

/**
 * A first turn left uncompared because the bounded ancestor search stopped at its limit says so:
 * "comparison search stopped early", in the share reports and the inspector.
 */
describe("baselineSearchTruncated is shown", () => {
  const turns = [
    turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
    turn(2, { kind: "FIRST_TURN", cacheHitRate: 0, baselineUnreliable: true }),
    turn(3, { kind: "FIRST_TURN", cacheHitRate: 0, baselineUnreliable: true, baselineSearchTruncated: true }),
  ];

  it("share reports list the turns whose search stopped early", () => {
    const m = build(session({ compactionCount: 0 }), turns);
    expect(m.unreliableBaselineTurns).toEqual([2, 3]);
    expect(m.truncatedBaselineSearchTurns).toEqual([3]);
    expect(renderMarkdown(m)).toContain(
      "| No reliable comparison turn | turns 2, 3 (not compared: no proven parent; comparison search stopped early for turn 3) |"
    );
    expect(renderHtml(m)).toContain("comparison search stopped early for turn 3");
  });

  it("without a truncated search the wording is unchanged", () => {
    const m = build(session({ compactionCount: 0 }), turns.slice(0, 2));
    expect(m.truncatedBaselineSearchTurns).toEqual([]);
    expect(renderMarkdown(m)).toContain("| No reliable comparison turn | turn 2 (not compared: no proven parent) |");
    expect(renderHtml(m)).not.toContain("stopped early");
  });

  it("the inspector says the comparison search stopped early", () => {
    expect(inspectorLocation(turns[2].diagnosis).note?.detail).toContain("comparison search stopped early");
    expect(inspectorLocation(turns[1].diagnosis).note?.detail).not.toContain("stopped early");
  });
});
