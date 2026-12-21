import { describe, expect, it } from "vitest";
import { formatExitSummary } from "../src/launcher/hud.js";
import type { CacheBreakKind } from "../src/types.js";
import { turn } from "./helpers/field-fixtures.js";

/**
 * N29: breaks that are not a byte divergence (the cache expired, a slot was evicted, the model
 * changed, ...) have no path and no byte offset. The exit summary printed the placeholders
 * instead: "Worst break: Turn #5 (TTL_EXPIRED) at $ (byte 0) -> -$0.42", coordinates that do
 * not exist.
 */
const worstLine = (text: string): string => text.split("\n").find((l) => l.includes("Worst break")) ?? "";

describe("N29: the exit summary's worst break", () => {
  const NO_LOCATION: CacheBreakKind[] = ["TTL_EXPIRED", "SLOT_EVICTED", "LOOKBACK_MISS", "PREFIX_TOO_SHORT", "MODEL_CHANGED", "UNKNOWN"];
  for (const kind of NO_LOCATION) {
    it(`${kind} without a location names no coordinates`, () => {
      const text = formatExitSummary([turn(5, { kind, byteOffset: null, jsonPath: null, wastedUsd: 0.42, wastedTokens: 9000 })], "ui");
      expect(worstLine(text)).toBe(`[kvdiff] Worst break: Turn #5 (${kind}) -> -$0.42, re-read 9,000 tok`);
      expect(text).not.toMatch(/at \$ |byte 0/);
    });
  }

  it("a real location is still printed, and a real byte 0 too", () => {
    const located = formatExitSummary([turn(2, { kind: "VOLATILE_SYSTEM", byteOffset: 120, jsonPath: "$.system", wastedUsd: 0.1, wastedTokens: 0 })], "ui");
    expect(worstLine(located)).toBe("[kvdiff] Worst break: Turn #2 (VOLATILE_SYSTEM) at $.system (byte 120) -> -$0.10");
    const atStart = formatExitSummary([turn(2, { kind: "HISTORY_MUTATED", byteOffset: 0, jsonPath: "$", wastedUsd: 0.1, wastedTokens: 0 })], "ui");
    expect(worstLine(atStart)).toBe("[kvdiff] Worst break: Turn #2 (HISTORY_MUTATED) at $ (byte 0) -> -$0.10");
  });

  it("half a location prints the half that exists", () => {
    const pathOnly = formatExitSummary([turn(2, { kind: "TOOL_REORDER", byteOffset: null, jsonPath: "$.tools", wastedUsd: 0.1, wastedTokens: 0 })], "ui");
    expect(worstLine(pathOnly)).toBe("[kvdiff] Worst break: Turn #2 (TOOL_REORDER) at $.tools -> -$0.10");
    const byteOnly = formatExitSummary([turn(2, { kind: "HISTORY_MUTATED", byteOffset: 77, jsonPath: null, wastedUsd: 0.1, wastedTokens: 0 })], "ui");
    expect(worstLine(byteOnly)).toBe("[kvdiff] Worst break: Turn #2 (HISTORY_MUTATED) at byte 77 -> -$0.10");
  });

  it("an unavailable location still says why", () => {
    const text = formatExitSummary([turn(2, { kind: "HISTORY_MUTATED", byteOffset: null, jsonPath: null, locationUnavailable: "pruned", wastedUsd: 0.1, wastedTokens: 0 })], "ui");
    expect(worstLine(text)).toBe("[kvdiff] Worst break: Turn #2 (HISTORY_MUTATED) location unavailable (pruned) -> -$0.10");
  });
});
