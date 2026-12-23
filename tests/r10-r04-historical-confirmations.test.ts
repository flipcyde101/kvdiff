import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateSessionGates } from "../src/cli.js";
import type { TokenUsage } from "../src/types.js";
import { openStore, useCleanups } from "./helpers/cleanup.js";
import { confirmedCompactionDb, fits, kept, usage } from "./helpers/recorded-compaction.js";

/**
 * Astra R04 (historical), Neon T05, Astra B10-07: a compaction an earlier 0.2 development build
 * confirmed is checked again on open against this build's rule, from the stored requests and counts.
 * One that the rule no longer confirms (the two size bounds cannot hold the measured prompt, a kept
 * part nothing bounds, a body that is gone) becomes a possible compaction with an unknown loss, no
 * re-cache and no attribution, and its explanation says it had been confirmed. Its evidence gaps are
 * an explicit empty list, so --fail-on-compaction still fails on it and a later compaction can link
 * to it. One that still holds keeps its confirmation and re-cache.
 */

const cleanups = useCleanups();
const devDb = (curr: TokenUsage, opts?: { currBody?: string; attribution?: string }) => confirmedCompactionDb(cleanups, curr, opts);
const open = (path: string) => openStore(cleanups, path);

function expectWithdrawn(path: string) {
  const store = open(path);
  const t = store.getSessionTurns("p")[1];
  expect(t.diagnosis.kind).toBe("NONE");
  expect(t.diagnosis.wastedUsd).toBeNull();
  expect(t.diagnosis.wastedTokens).toBe(0);
  expect(t.diagnosis.compaction).toMatchObject({ confidence: "possible", expected: false, prefixService: "unknown", recacheUsd: null, evidenceGaps: [] });
  expect(t.diagnosis.compaction).not.toHaveProperty("attribution");
  expect(t.diagnosis.summary).toMatch(/as a confirmed compaction/);
  expect(t.diagnosis.summary).not.toMatch(/counted loss/);
  const s = store.getSessionSummary("p")!;
  expect(s.compactionCount).toBe(0);
  expect(store.getLiveSessionSummary("p")).toEqual(s);
  // --fail-on-compaction fails on the agent's own compaction (2), it is not insufficient data (3).
  expect(evaluateSessionGates(store, "p", { failOnBreak: false, failOnCompaction: true }).status).toBe("failed");
  return t;
}

describe("historical confirmations are checked against this build's rule", () => {
  it("bounds that cannot hold the measured prompt: withdrawn", () => {
    expectWithdrawn(devDb(usage(kept, fits + 1), { attribution: "upper_bound" }));
  });

  it("the earlier request's body or this one's is gone: withdrawn", () => {
    expectWithdrawn(devDb(usage(kept, fits), { currBody: "" }));
  });

  it("control: a confirmation the rule still makes keeps its re-cache", () => {
    const store = open(devDb(usage(kept, fits)));
    const t = store.getSessionTurns("p")[1];
    expect(t.diagnosis.kind).toBe("COMPACTED");
    expect(t.diagnosis.compaction?.confidence).toBe("confirmed");
    expect(t.diagnosis.wastedUsd).toBeGreaterThan(0);
    expect(store.getSessionSummary("p")!.compactionCount).toBe(1);
  });

  it("a second open changes nothing", () => {
    const path = devDb(usage(kept, fits + 1));
    const first = open(path).getSessionTurns("p");
    expect(open(path).getSessionTurns("p")).toEqual(first);
  });
});

describe("B10-07, T05: a compaction confirmed only because nothing was kept", () => {
  it("explains its former confirmation and keeps an explicit empty gap list", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-b1007-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = devDb(usage(0, 4_000), { attribution: "upper_bound" });
    const db = new DatabaseSync(path);
    db.prepare("UPDATE turns SET diagnosis_json = json_set(diagnosis_json, '$.compaction.keptPrefixEmpty', json('true')) WHERE turn_index = 2").run();
    db.close();
    expectWithdrawn(path);
  });
});
