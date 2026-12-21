import { describe, expect, it } from "vitest";
import { buildShareModel, renderHtml, renderMarkdown } from "../src/report/share.js";
import { generationStatusText, splitHealNotes } from "../src/report/measure-labels.js";
import { generationLabel } from "../ui/src/labels.js";
import type { CacheDiagnosis, SessionSummary, TurnSummary } from "../src/types.js";

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "s",
    label: "s",
    command: null,
    healed: false,
    createdAtMs: Date.UTC(2026, 11, 18),
    turnCount: 3,
    avgCacheHitRate: 0.9,
    weightedCacheHitRate: 0.9,
    hitRateTurnCount: 2,
    totalCostUsd: 1,
    knownCostUsd: 1,
    pricedTurnCount: 3,
    localTurnCount: 0,
    unpricedTurnCount: 0,
    unpricedByReason: { unpriced: 0, unmeasured: 0, legacy: 0 },
    priceCoverage: 1,
    totalWastedUsd: 0.04,
    knownWastedUsd: 0.04,
    unpricedWasteTurnCount: 0,
    totalWastedTokens: 4_000,
    totalWastedMs: 0,
    breakCount: 1,
    compactionCount: 0,
    compactionRecacheUsd: 0,
    compactionRecacheTokens: 0,
    cacheReadCostUsd: null,
    cacheWriteCostUsd: null,
    uncachedInputCostUsd: null,
    ...over,
  };
}

function turn(turnIndex: number, d: Partial<CacheDiagnosis>, over: Partial<TurnSummary> = {}): TurnSummary {
  return {
    id: turnIndex,
    sessionId: "s",
    turnIndex,
    timestampMs: Date.UTC(2026, 11, 18) + turnIndex * 60_000,
    provider: "anthropic",
    endpoint: "/v1/messages",
    model: "claude-sonnet-5-5",
    statusCode: 200,
    latencyMs: 100,
    healed: false,
    healChanges: [],
    usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 1 },
    costUsd: 0.01,
    costStatus: "priced",
    ...over,
    diagnosis: {
      kind: "NONE",
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "",
      wastedUsd: 0,
      cacheHitRate: 0.9,
      ...d,
    },
  };
}

const build = (s: SessionSummary, turns: TurnSummary[], includeExcerpts = false) =>
  buildShareModel({ session: s, turns }, { includeExcerpts, version: "9.9.9" });

const all = (m: ReturnType<typeof build>) => `${renderMarkdown(m)}\n${renderHtml(m)}`;

describe("H8: a skipped heal is reported as skipped, never as applied", () => {
  it("splits applied changes from skip notes", () => {
    expect(splitHealNotes(["reordered 2 tool definitions by name", "heal skipped: messages[0].content is missing"])).toEqual({
      applied: ["reordered 2 tool definitions by name"],
      skipped: ["messages[0].content is missing"],
    });
  });

  it("the share names a skipped heal without its schema detail", () => {
    const m = build(session(), [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
      turn(2, { kind: "NONE" }, { healChanges: ["heal skipped: messages[0].content is missing"] }),
      turn(3, { kind: "NONE" }, { healed: true, healChanges: ["reordered 2 tool definitions by name"] }),
    ]);
    expect(m.healNotes).toEqual([
      // C06 (round 5): a neutral label; the reason may be a valid but unsupported operation
      { turn: 2, notes: ["heal skipped"] },
      { turn: 3, notes: ["reordered 2 tool definitions by name"] },
    ]);
    const text = all(m);
    expect(text).not.toContain("messages[0]");
    expect(text).not.toMatch(/Healed requests|\*\*Healed \(--heal\)/);
  });

  it("C06 (round 5): a valid request of an operation without healing is not called unrecognised", () => {
    for (const reason of ["this operation has no supported healing", "this route has no supported healing", "body is not JSON"]) {
      const m = build(session(), [turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }, { healChanges: [`heal skipped: ${reason}`] })]);
      expect(m.healNotes).toEqual([{ turn: 1, notes: ["heal skipped"] }]);
      expect(all(m)).not.toMatch(/not recognised|no supported healing|not JSON/);
    }
  });
});

describe("B04: an unfinished generation is not called a cut-off stream", () => {
  it("uses a cause-neutral label in the share and the UI", () => {
    expect(generationStatusText("unterminated")).toBe("Generation unfinished");
    const t = turn(2, { kind: "NONE" }, { generationStatus: "unterminated" });
    expect(generationLabel(t)?.text).toBe("Generation unfinished");
    expect(generationLabel(t)?.detail).not.toMatch(/stream ended/i);
  });
});

describe("A04: kind subtotals keep pricing qualifications; every chart state keeps incompleteness", () => {
  it("an approximate break makes its kind subtotal approximate", () => {
    const m = build(session(), [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
      turn(2, { kind: "TOOL_REORDER", wastedUsd: 0.04, wastedTokens: 4_000 }, { costUncertainReasons: ["CACHE_WRITE_SPLIT_INFERRED"] }),
    ]);
    const k = m.kinds.find((x) => x.kind === "TOOL_REORDER")!;
    expect(k.lostText).toBe("~$0.0400");
    expect(k.qualifiers).toContain("approximate: cache-write 5m/1h split inferred");
    for (const text of [renderMarkdown(m), renderHtml(m)]) expect(text).not.toMatch(/\| \$0\.0400 \|/);
  });

  it("an incomplete first turn or unmeasured turn is still marked incomplete in the chart", () => {
    const m = build(session(), [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }, { generationStatus: "unterminated" }),
      turn(2, { kind: "USAGE_UNAVAILABLE", cacheHitRate: null }, { generationStatus: "provider_error" }),
      turn(3, { kind: "NONE", cacheHitRate: 0.9 }),
    ]);
    expect(m.bars.map((b) => [b.turn, b.state, b.incomplete])).toEqual([
      [1, "warmup", true],
      [2, "unmeasured", true],
      [3, "hit", false],
    ]);
  });
});

describe("H8: heal-skip prefix is shared by the healer and the presenters", () => {
  it("uses one prefix", async () => {
    const { HEAL_SKIPPED_PREFIX } = await import("../src/heal/canonicalize.js");
    const { HEAL_SKIPPED_NOTE_PREFIX } = await import("../src/report/measure-labels.js");
    expect(HEAL_SKIPPED_PREFIX).toBe(HEAL_SKIPPED_NOTE_PREFIX);
  });
});
