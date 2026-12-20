import { describe, expect, it } from "vitest";
import { turnLossLabel } from "../ui/src/labels.js";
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
