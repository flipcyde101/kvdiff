import { describe, expect, it } from "vitest";
import type { TokenUsage } from "../src/types.js";
import { openStore, useCleanups } from "./helpers/cleanup.js";
import { body, confirmedCompactionDb, currBody, expectOrdinary, history, reopenAsDev, storedRow, system, usage } from "./helpers/recorded-compaction.js";

/*
 * Astra round 12 B11-01: a confirmation re-checked as not a compaction (a structural gap, or no
 * compaction shape) became an ordinary history change whatever its cache reads, and its loss was
 * rebuilt without the healthy-hit margin: a full hit read as a $0 break, and a hit one token short as
 * a counted one-token loss. It now follows the ordinary rules: a healthy hit is no break (kind NONE,
 * measured $0), keeping the gaps found or dropping a note without a shape; a real miss stays an
 * ordinary history change.
 *
 * Fixtures shared with r11-b1101-recheck-structural-gaps.test.ts. Original note follows.
 *
 * Astra B11-01: re-checking a compaction an earlier 0.2 development build confirmed told apart only
 * "still confirmed" and "not". When this build's checks find the two requests are not structured as
 * a compaction (a structural gap such as a changed system prompt, or no compaction shape at all),
 * the row became a possible compaction with the old, empty gap list, which claims every structural
 * check passed, and an unknown loss. It is now an ordinary history change: the gaps found are kept
 * (no note at all without a shape) and its loss is rebuilt from the baseline's prompt, like a 0.1.x
 * compaction recorded under the earlier rule. A service-only failure is still a possible compaction.
 */

const cleanups = useCleanups();
const devDb = (curr: TokenUsage, opts?: { currBody?: string; attribution?: string }) => confirmedCompactionDb(cleanups, curr, opts);
const open = (path: string) => openStore(cleanups, path);

function expectHit(path: string, gaps: string[] | null) {
  const store = open(path);
  const t = store.getSessionTurns("p")[1];
  expect(t.diagnosis.kind).toBe("NONE");
  expect(t.diagnosis.wastedTokens).toBe(0);
  expect(t.diagnosis.wastedUsd).toBe(0);
  expect(t.diagnosis.summary).toMatch(/healthy cache hit/);
  if (gaps === null) expect(t.diagnosis.compaction).toBeUndefined();
  else expect(t.diagnosis.compaction).toMatchObject({ confidence: "possible", evidenceGaps: gaps, prefixService: "unknown", recacheUsd: null });
  const s = store.getSessionSummary("p")!;
  expect([s.breakCount, s.compactionCount, s.wasteUnknownTurnCount, s.totalWastedUsd]).toEqual([0, 0, 0, 0]);
  expect(store.getLiveSessionSummary("p")).toEqual(s);
  store.close();
  const first = storedRow(path);
  reopenAsDev(path);
  open(path).close();
  expect(storedRow(path)).toEqual(first);
}

// The baseline's prompt is 60,000 tokens; this turn's is a little longer.
describe("B11-01 (round 12): a re-checked confirmation follows the healthy-hit rule", () => {
  const longer = JSON.stringify(body(history(18)));
  const changed = JSON.stringify({ ...currBody, system: system + " Prefer small commits." });

  it("no compaction shape, every baseline token read: a hit with no note", () => {
    expectHit(devDb(usage(60_000, 62_000), { currBody: longer }), null);
  });

  it("no compaction shape, one token short: a hit, not a one-token loss", () => {
    expectHit(devDb(usage(59_999, 62_000), { currBody: longer }), null);
  });

  it("a structural gap with a healthy hit keeps its gap", () => {
    expectHit(devDb(usage(60_000, 62_000), { currBody: changed }), ["context_changed"]);
  });

  it("control: past the margin it is an ordinary history change with its loss", () => {
    expectOrdinary(cleanups, devDb(usage(50_000, 62_000), { currBody: longer }), null);
  });
});
