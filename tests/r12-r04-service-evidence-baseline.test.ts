import { describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { detectCompaction } from "../src/diff/compaction.js";
import { useCleanups } from "./helpers/cleanup.js";
import { body, history, recordedNote, summary, system, T0, usage, writeDevDb } from "./helpers/recorded-compaction.js";

/*
 * Astra round 12 R04: a historical note naming its own possible predecessor (predecessorTurnIndex)
 * had its "served" claim checked against the ordinary comparison baseline (prevTurnIndex) instead.
 * A claim the named predecessor supports was cleared, and one only the other turn supported was kept.
 * The claim is now checked against the turn the note names; the ordinary loss still uses prevTurnIndex.
 */

const cleanups = useCleanups();

const longBody = body(history(16));
const otherBody = body([{ role: "user", content: "Rename the config loader." }], "You review pull requests.");
const currBody = body([summary], system + " Prefer small commits.");
const shape = detectCompaction("anthropic", longBody, currBody)!;
const kept = shape.keptTokenBound!;
const fits = kept + shape.newItemBytes;

/** Turns 1 and 2 with the given bodies; turn 3 an ordinary miss against turn 2 whose note names turn 1. */
function devDb(first: object, second: object): string {
  const plain = JSON.stringify({ kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "FIRST_TURN", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.8 });
  const firstTurn = { usage: usage(50_000, 60_000), hitRate: 0.5, wastedUsd: 0, kind: "FIRST_TURN", diagnosis: plain };
  const curr = usage(kept, fits);
  const compaction = recordedNote(curr, { recacheUsd: null, confidence: "possible", expected: false, evidenceGaps: ["context_changed"], predecessorTurnIndex: 1 });
  return writeDevDb(cleanups, [
    { ...firstTurn, atMs: T0, startedMs: T0 - 100, requestBody: JSON.stringify(first) },
    { ...firstTurn, atMs: T0 + 10_000, startedMs: T0 + 9_900, requestBody: JSON.stringify(second) },
    {
      atMs: T0 + 30_000, startedMs: T0 + 29_000, usage: curr, hitRate: 0.5, wastedUsd: 0.027, kind: "HISTORY_MUTATED",
      diagnosis: JSON.stringify({ kind: "HISTORY_MUTATED", byteOffset: 10, jsonPath: "$.system", prevSnippet: "", currSnippet: "", summary: "History changed.", wastedUsd: 0.027, wastedTokens: 9000, wastedMs: null, cacheHitRate: 0.1, prevTurnIndex: 2, compaction }),
      requestBody: JSON.stringify(currBody),
    },
  ]);
}

function third(path: string) {
  const store = new KvStore(path);
  cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
  const t = store.getSessionTurns("p")[2];
  return { kind: t.diagnosis.kind, service: t.diagnosis.compaction?.prefixService, prev: t.diagnosis.prevTurnIndex, predecessor: t.diagnosis.compaction?.predecessorTurnIndex };
}

describe("R04 (round 12): a note's service claim is checked against the turn it names", () => {
  it("only the named predecessor supports it: kept", () => {
    expect(third(devDb(longBody, otherBody))).toEqual({ kind: "HISTORY_MUTATED", service: "served", prev: 2, predecessor: 1 });
  });

  it("only the ordinary baseline supports it: cleared", () => {
    expect(third(devDb(otherBody, longBody))).toEqual({ kind: "HISTORY_MUTATED", service: "unknown", prev: 2, predecessor: 1 });
  });
});
