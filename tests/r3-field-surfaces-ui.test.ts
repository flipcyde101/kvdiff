import { describe, expect, it } from "vitest";
import {
  compactionFigures,
  inspectorLocation,
  possibleCompactionNote,
  snippetSourceLabel,
  turnTags,
  usageConflictNote,
} from "../ui/src/labels.js";
import { confirmed, conflictUsage, possible, turn } from "./helpers/field-fixtures.js";

describe("UI: possible compaction", () => {
  it("an ordinary miss with partial evidence gets a possible-compaction note naming the gaps", () => {
    const note = possibleCompactionNote(turn(5, { compaction: possible }).diagnosis);
    expect(note?.title).toBe("Possible compaction");
    expect(note?.detail).toContain("12 → 4 messages");
    expect(note?.detail).toContain("no compaction summary marker");
    expect(note?.detail).toContain("baseline not the proven predecessor");
    expect(note?.detail).toContain("ordinary miss");
    expect(turnTags(turn(5, { compaction: possible })).map((t) => t.text)).toEqual(["History rewritten", "Possible compaction"]);
  });

  it("a confirmed compaction has no possible note and keeps its tags", () => {
    const t = turn(17, { kind: "COMPACTED", compaction: confirmed });
    expect(possibleCompactionNote(t.diagnosis)).toBeNull();
    expect(turnTags(t).map((x) => x.text)).toEqual(["Context compacted"]);
  });

  it("an older downgraded compaction (no confidence set before 0.2) still reads as possible on a miss", () => {
    const legacy = { ...possible, confidence: undefined, uncachedTokens: undefined, newContentTokens: undefined, evidenceGaps: undefined };
    expect(possibleCompactionNote(turn(5, { compaction: legacy }).diagnosis)?.detail).toContain("evidence is partial");
  });
});

describe("UI: compaction figures are measured token counts", () => {
  // Round 7 (7A03): the measured uncached count is shown once and no longer a second time as
  // "Summary re-cache" (nothing measures how much of it is the summary).
  it("confirmed: the uncached count (measured, shown once) and the one-time cost", () => {
    expect(compactionFigures(confirmed)).toEqual([
      { label: "Messages", value: "12 → 4" },
      { label: "Replaced", value: "10 · 1 kept" },
      { label: "Still cached", value: "3,000 tok" },
      { label: "Uncached after compaction", value: "9,000 tok" },
      { label: "One-time cost", value: "$0.0123" },
    ]);
  });

  it("possible: no summary share, no new content, no one-time cost (the miss is counted as usual)", () => {
    const figs = compactionFigures(possible);
    expect(figs.map((f) => f.label)).toEqual(["Messages", "Replaced", "Still cached", "Not cached"]);
    expect(figs.some((f) => f.value.includes("est."))).toBe(false);
    const devRow = { ...possible, rewrittenTokens: 7000, newContentTokens: 2000, attribution: "estimated" as const };
    expect(compactionFigures(devRow).map((f) => f.label)).toEqual(["Messages", "Replaced", "Still cached", "Not cached"]);
  });

  it("an earlier 0.2 development row whose re-cache was a byte-share estimate still says so", () => {
    const devRow = { ...confirmed, rewrittenTokens: 7000, newContentTokens: 2000, attribution: "estimated" as const };
    expect(compactionFigures(devRow).find((f) => f.label === "Summary re-cache")?.value).toBe("~7,000 tok (est.)");
  });

  it("rows from before uncachedTokens keep the old Rewritten figure", () => {
    const old = { ...confirmed, uncachedTokens: undefined, newContentTokens: undefined, attribution: undefined };
    expect(compactionFigures(old).map((f) => f.label)).toEqual(["Messages", "Replaced", "Still cached", "Rewritten", "One-time cost"]);
  });
});

describe("UI: baseline inferred and excerpt provenance", () => {
  it("an inferred baseline is named next to the location, also when the location is unavailable", () => {
    expect(inspectorLocation(turn(5, { baselineInferred: true }).diagnosis).inferred).toBe("Comparison turn inferred, not proven");
    expect(inspectorLocation(turn(5, { baselineInferred: true, locationUnavailable: "pruned" }).diagnosis).inferred).toBe(
      "Comparison turn inferred, not proven"
    );
    expect(inspectorLocation(turn(5).diagnosis).inferred).toBeNull();
  });

  it("an excerpt whose source turn was not recorded is not labelled with a guessed turn", () => {
    expect(snippetSourceLabel(turn(5, { prevTurnIndex: 3 }))).toBe("Turn 3");
    expect(snippetSourceLabel(turn(5, { prevTurnIndex: null }))).toBe("Turn 4");
    expect(snippetSourceLabel(turn(5, { prevTurnIndex: null, excerptProvenance: "unverified" }))).toBe("Earlier turn (source not recorded)");
  });
});

describe("UI: provider counter conflicts", () => {
  it("shows the reported and used values and says the turn is unmeasured", () => {
    const t = turn(6, { kind: "USAGE_UNAVAILABLE", cacheHitRate: null, wastedUsd: null }, { usage: conflictUsage, costUsd: null, costStatus: "unmeasured" });
    const note = usageConflictNote(t.usage);
    expect(note?.title).toBe("Provider counters disagree");
    expect(note?.detail).toContain("unmeasured");
    expect(note?.rows).toEqual(["cache-write count above the prompt left after cache reads: 1,200 reported, 500 used"]);
    expect(turnTags(t).map((x) => x.text)).toContain("Counters disagree");
  });

  it("an unknown conflict code from a newer build gets a generic name; no conflicts gives no note", () => {
    const u = { ...conflictUsage, conflicts: [{ code: "SOMETHING_NEW" as never, reported: 3, used: 2 }] };
    expect(usageConflictNote(u)?.rows).toEqual(["counters disagree: 3 reported, 2 used"]);
    expect(usageConflictNote({ ...conflictUsage, conflicts: undefined })).toBeNull();
  });
});
