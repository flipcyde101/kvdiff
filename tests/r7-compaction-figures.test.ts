import { describe, expect, it } from "vitest";
import { compactionFigures } from "../ui/src/labels.js";
import { confirmed, possible } from "./helpers/field-fixtures.js";

/**
 * Astra 7A03: a confirmed compaction's uncached tokens are measured, but nothing measures how
 * many of them are the summary: the request can also carry content appended after it (7,000
 * summary tokens and 2,000 new ones are the same 9,000). The inspector showed the one figure
 * twice, the second time as "Summary re-cache".
 */
describe("7A03: the inspector shows the measured uncached count once, under a neutral label", () => {
  it("a confirmed compaction", () => {
    const figs = compactionFigures(confirmed);
    expect(figs).toEqual([
      { label: "Messages", value: "12 → 4" },
      { label: "Replaced", value: "10 · 1 kept" },
      { label: "Still cached", value: "3,000 tok" },
      { label: "Uncached after compaction", value: "9,000 tok" },
      { label: "One-time cost", value: "$0.0123" },
    ]);
    expect(figs.filter((f) => f.value === "9,000 tok")).toHaveLength(1);
    expect(figs.some((f) => /summary/i.test(f.label))).toBe(false);
  });

  it("an estimate is shown only where one was recorded, and says it is one", () => {
    const devRow = { ...confirmed, rewrittenTokens: 7000, newContentTokens: 2000, attribution: "estimated" as const };
    expect(compactionFigures(devRow).map((f) => `${f.label}: ${f.value}`)).toEqual([
      "Messages: 12 → 4",
      "Replaced: 10 · 1 kept",
      "Still cached: 3,000 tok",
      "Uncached after compaction: 9,000 tok",
      "Summary re-cache: ~7,000 tok (est.)",
      "One-time cost: $0.0123",
    ]);
  });

  it("a possible compaction keeps its plain Not cached figure", () => {
    expect(compactionFigures(possible).map((f) => f.label)).toEqual(["Messages", "Replaced", "Still cached", "Not cached"]);
  });
});
