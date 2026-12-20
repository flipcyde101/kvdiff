import { describe, expect, it } from "vitest";
import { inspectorHitText, inspectorLocation, turnLossLabel, turnTags } from "../ui/src/labels.js";
import type { CacheDiagnosis, TurnSummary } from "../src/types.js";

function turn(over: Partial<TurnSummary> = {}, d: Partial<CacheDiagnosis> = {}): TurnSummary {
  return {
    id: 1,
    sessionId: "s",
    turnIndex: 3,
    timestampMs: 0,
    provider: "anthropic",
    endpoint: "/v1/messages",
    model: "claude-sonnet-4-5",
    statusCode: 200,
    latencyMs: 100,
    healed: false,
    healChanges: [],
    usage: {
      inputTokens: 100,
      cacheReadTokens: 900,
      cacheWriteTokens: 0,
      outputTokens: 1,
      totalPromptTokens: 1000,
      usageAvailable: true,
      reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true },
    },
    costUsd: 0.0123,
    costStatus: "priced",
    ...over,
    diagnosis: {
      kind: "HISTORY_MUTATED",
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "",
      wastedUsd: null,
      cacheHitRate: 0.9,
      ...d,
    },
  };
}

describe("H3: loss availability is established apart from prompt counters", () => {
  it("complete prompt counters with no recorded loss are unknown, not none", () => {
    const historical = turn({}, { wastedUsd: null }); // wastedTokens absent (older diagnosis)
    expect(historical.diagnosis.wastedTokens).toBeUndefined();
    expect(turnLossLabel(historical)).toBe("unknown");
  });

  it("an explicitly measured zero is none", () => {
    expect(turnLossLabel(turn({}, { wastedUsd: 0 }))).toBe("none");
    expect(turnLossLabel(turn({}, { wastedUsd: null, wastedTokens: 0 }))).toBe("none");
  });

  it("missing usage stays unknown even with zero stand-in figures", () => {
    expect(turnLossLabel(turn({}, { kind: "USAGE_UNAVAILABLE", wastedUsd: null, wastedTokens: 0, cacheHitRate: null }))).toBe("unknown");
  });
});

describe("A11: an unavailable location hides stray stored coordinates", () => {
  const stray = { byteOffset: 812, jsonPath: "$.input[3]", prevSnippet: "abc", currSnippet: "abd" };

  it("server-side history with stray coordinates shows no offset, path or excerpt", () => {
    const where = inspectorLocation(turn({}, { ...stray, locationUnavailable: "server_side_history" }).diagnosis);
    expect(where.note?.title).toMatch(/Server-side history/);
    expect(where).toMatchObject({ jsonPath: "not comparable", byteOffset: "not comparable", showCoordinates: false, showSnippets: false });
  });

  it("an unreliable baseline with stray coordinates shows the no-comparison note instead", () => {
    const where = inspectorLocation(turn({}, { ...stray, kind: "FIRST_TURN", baselineUnreliable: true }).diagnosis);
    expect(where.note?.title).toBe("No reliable comparison turn");
    expect(where.showSnippets).toBe(false);
    expect(where.byteOffset).toBe("not comparable");
  });

  it("an ordinary located break still shows its coordinates and excerpt", () => {
    const where = inspectorLocation(turn({}, stray).diagnosis);
    expect(where).toEqual({ note: null, jsonPath: "$.input[3]", byteOffset: "812", showCoordinates: true, showSnippets: true, inferred: null });
  });
});

describe("A12: healing is tagged apart from the diagnosis", () => {
  it("a healed compaction shows both Healed and Context compacted", () => {
    expect(turnTags(turn({ healed: true }, { kind: "COMPACTED" }))).toEqual([
      { text: "Healed", tone: "healed" },
      { text: "Context compacted", tone: "expected" },
    ]);
  });

  it("a healed hit shows only Healed; a plain hit shows nothing; an incomplete break shows all it has", () => {
    expect(turnTags(turn({ healed: true }, { kind: "NONE" }))).toEqual([{ text: "Healed", tone: "healed" }]);
    expect(turnTags(turn({}, { kind: "NONE" }))).toEqual([]);
    // N12: an incomplete generation is not counted as a break, so its diagnosis is not drawn hot.
    expect(turnTags(turn({ generationStatus: "unterminated" }, { kind: "TOOL_REORDER" }))).toEqual([
      { text: "Generation unfinished", tone: "incomplete" },
      { text: "Tool order changed", tone: "plain" },
    ]);
    expect(turnTags(turn({}, { kind: "TOOL_REORDER" }))).toEqual([{ text: "Tool order changed", tone: "hot" }]);
  });
});

describe("A13: an unreliable baseline is not read as a warm-up", () => {
  it("names the comparison as missing before warm-up formatting", () => {
    expect(inspectorHitText(turn({}, { kind: "FIRST_TURN", baselineUnreliable: true, cacheHitRate: 0.4 }))).toBe("not compared");
    expect(inspectorHitText(turn({}, { kind: "FIRST_TURN", cacheHitRate: 0.4 }))).toBe("warm-up");
    expect(inspectorHitText(turn({}, { kind: "FIRST_TURN", cacheHitRate: null }))).toBe("n/a");
    expect(inspectorHitText(turn({ generationStatus: "provider_error" }, { kind: "HISTORY_MUTATED", cacheHitRate: 0.4 }))).toBe("~40% · partial");
  });
});
