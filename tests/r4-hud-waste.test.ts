import { describe, expect, it } from "vitest";
import { formatExitSummary } from "../src/launcher/hud.js";
import type { TurnSummary } from "../src/types.js";

/** Fourth review, N06 (HUD): a waste figure priced on an assumption says so, like spend does. */

function turn(i: number, kind: string, wastedUsd: number, uncertain: boolean): TurnSummary {
  return {
    id: i, sessionId: "s", turnIndex: i, timestampMs: 1_766_000_000_000 + i, provider: "openai", endpoint: "/v1/responses", model: "gpt-5.4",
    statusCode: 200, latencyMs: 10, healed: false, healChanges: [],
    usage: { inputTokens: 50_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: 50_000, cacheWriteImplied: true },
    costUsd: 0.1, costStatus: "priced", ...(uncertain ? { costUncertainReasons: ["CACHE_WRITE_UNREPORTED"] } : {}),
    diagnosis: { kind, byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd, wastedTokens: wastedUsd > 0 ? 40_000 : 0, cacheHitRate: 0 },
    bodyStatus: "stored", generationStatus: "complete",
  } as unknown as TurnSummary;
}

describe("N06: the HUD waste amount is qualified by pricing uncertainty", () => {
  it("a miss priced with an unreported write premium is marked as an estimate", () => {
    const line = formatExitSummary([turn(1, "FIRST_TURN", 0, false), turn(2, "HISTORY_MUTATED", 0.12, true)], "ui");
    expect(line).toMatch(/Wasted: \$0\.12 \(estimated: 1 miss rests on an assumption\)/);
  });

  it("an exactly priced miss is not", () => {
    const line = formatExitSummary([turn(1, "FIRST_TURN", 0, false), turn(2, "HISTORY_MUTATED", 0.12, false)], "ui");
    expect(line).toMatch(/Wasted: \$0\.12(?! \(estimated)/);
  });
});
