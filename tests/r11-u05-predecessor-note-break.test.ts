import { describe, expect, it } from "vitest";
import { openStore, useCleanups } from "./helpers/cleanup.js";
import { bodylessDb, noteBase as base, noteDiagnosis as diag } from "./helpers/recorded-compaction.js";

/**
 * Neon U05: a possible-predecessor note (predecessorTurnIndex set) sits on a turn compared with its
 * own baseline, and "the comparison above stands". The re-evaluation of an earlier build's rows
 * retired the loss of such a turn when its kind was HISTORY_MUTATED, as if the loss had been charged
 * on the unproven predecessor: a real break against the turn's own baseline became an unmeasured
 * NONE, and the session lost one break. The hit form (kind NONE) already kept its comparison.
 */

const cleanups = useCleanups();
const devDb = (kind: string, d: string) => bodylessDb(cleanups, kind, d);
const open = (path: string) => openStore(cleanups, path);

describe("U05: a possible-predecessor note keeps its own comparison's break", () => {
  const note = { ...base, confidence: "possible", expected: false, evidenceGaps: ["baseline_not_proven"], recacheUsd: null, predecessorTurnIndex: 5 };

  it("a HISTORY_MUTATED break against the turn's own baseline keeps its loss", () => {
    const store = open(devDb("HISTORY_MUTATED", diag("HISTORY_MUTATED", { compaction: note })));
    const t = store.getSessionTurns("p")[1];
    expect(t.diagnosis.kind).toBe("HISTORY_MUTATED");
    expect(t.diagnosis.wastedTokens).toBe(9_000);
    expect(t.diagnosis.wastedUsd).toBeGreaterThan(0);
    expect(t.diagnosis.compaction).toMatchObject({ predecessorTurnIndex: 5 });
    expect(store.getSessionSummary("p")!.breakCount).toBe(1);
  });

  it("control: the same break charged on an unproven predecessor (no predecessorTurnIndex) is unmeasured", () => {
    const { predecessorTurnIndex: _p, ...compared } = note;
    const store = open(devDb("HISTORY_MUTATED", diag("HISTORY_MUTATED", { compaction: { ...compared, prefixService: "unknown" } })));
    const t = store.getSessionTurns("p")[1];
    expect(t.diagnosis.kind).toBe("NONE");
    expect(t.diagnosis.wastedUsd).toBeNull();
    expect(store.getSessionSummary("p")!.breakCount).toBe(0);
  });
});
