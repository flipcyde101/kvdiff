import { describe, expect, it } from "vitest";
import { buildShareModel, renderHtml, renderMarkdown } from "../src/report/share.js";
import type { SessionSummary, TurnSummary } from "../src/types.js";
import { compactedSession as session, openAiTurn as turn } from "./helpers/share-fixtures.js";

const build = (s: SessionSummary, turns: TurnSummary[]) =>
  buildShareModel({ session: s, turns }, { includeExcerpts: false, version: "9.9.9" });

describe("share report: compaction re-cache is not a loss", () => {
  const turns = [
    turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
    turn(2, { kind: "TOOL_REORDER", byteOffset: 1_670, jsonPath: "$.tools[9].name", wastedUsd: 0.3767, wastedTokens: 109_200 }),
    turn(3, { kind: "COMPACTED", wastedUsd: 0.0164, wastedTokens: 4_000 }),
  ];

  it("shows the re-cache on its own row and keeps Lost to misses at the misses", () => {
    const m = build(session(), turns);
    expect(m.lost.value).toBe("$0.3767");
    expect(m.compactionRecache).toBe("$0.0164");
    const md = renderMarkdown(m);
    expect(md).toContain("| Lost to misses | **\\$0.3767** |");
    expect(md).toContain("| Compaction re-cache | \\$0.0164 (expected, not counted in Lost to misses) |");
    const html = renderHtml(m);
    expect(html).toContain("+ $0.0164 compaction re-cache (expected)");
  });

  it("says unknown when the re-cache price is unknown, and tokens for a $0 re-cache", () => {
    expect(build(session({ compactionRecacheUsd: null }), turns).compactionRecache).toBe("unknown");
    expect(build(session({ compactionRecacheUsd: 0 }), turns).compactionRecache).toBe("4,000 tok");
    expect(build(session({ compactionCount: 0 }), turns).compactionRecache).toBeNull();
    expect(renderMarkdown(build(session({ compactionCount: 0 }), turns))).not.toContain("Compaction re-cache");
  });
});

describe("share report: server-side history and unreliable baselines show no location", () => {
  it("names server-side history and shows no byte offset or JSON path", () => {
    const m = build(session({ compactionCount: 0 }), [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
      turn(2, {
        kind: "UNKNOWN",
        locationUnavailable: "server_side_history",
        // Even a stray location must not reach a share.
        byteOffset: 42,
        jsonPath: "$.input[0].content",
        wastedTokens: 5_000,
        wastedUsd: 0.01,
      }),
    ]);
    const b = m.breaks[0];
    expect(b.byteOffset).toBeNull();
    expect(b.jsonPath).toBeNull();
    expect(b.locationNote).toBe("server-side history (Responses API): not byte-comparable");
    const md = renderMarkdown(m);
    expect(md).toMatch(/\| 2 \| Unexplained miss \| – \| server-side history \(Responses API\): not byte-comparable \|/);
    expect(md).not.toContain("$.input");
    expect(renderHtml(m)).not.toContain("$.input");
  });

  it("labels a first turn without a proven parent and lists it", () => {
    const m = build(session({ compactionCount: 0 }), [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
      turn(2, { kind: "FIRST_TURN", cacheHitRate: 0, baselineUnreliable: true }),
    ]);
    expect(m.bars[0].label).toBe("Warm-up");
    expect(m.bars[1].label).toBe("No reliable comparison turn");
    expect(m.unreliableBaselineTurns).toEqual([2]);
    expect(renderMarkdown(m)).toContain("| No reliable comparison turn | turn 2 (not compared: no proven parent) |");
    expect(renderHtml(m)).toContain("No reliable comparison turn");
  });
});
