import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { detectCompaction } from "../src/diff/compaction.js";
import type { TokenUsage } from "../src/types.js";
import { openStore, useCleanups } from "./helpers/cleanup.js";
import { confirmedCompactionDb, currBody, prevBody, system, usage } from "./helpers/recorded-compaction.js";

/**
 * Astra R04 (round 11 residual): a compaction note an earlier 0.2 development build stored on a turn
 * it did not confirm (an ordinary miss whose request was shaped like a compaction with a structural
 * gap) could keep its claim that the kept part was served, under a proof this build no longer makes.
 * The claim is now checked like a confirmation's, from the stored requests and counts, and cleared
 * (service unknown) when it does not hold or the evidence is gone. The turn's ordinary loss is kept.
 */

const cleanups = useCleanups();
const devDb = (curr: TokenUsage, opts?: { currBody?: string; attribution?: string }) => confirmedCompactionDb(cleanups, curr, opts);
const open = (path: string) => openStore(cleanups, path);

const changedBody = { ...currBody, system: system + " Prefer small commits." };
const changedShape = detectCompaction("anthropic", prevBody, changedBody)!;
const keptChanged = changedShape.keptTokenBound!;
const fitsChanged = keptChanged + changedShape.newItemBytes;

/** Turn 2 recorded as an ordinary miss whose note (context changed) claims the kept part was served. */
function servedNote(curr: TokenUsage, currText = JSON.stringify(changedBody)): string {
  const path = devDb(curr, { currBody: currText });
  const db = new DatabaseSync(path);
  db.exec(`UPDATE turns SET break_kind = 'HISTORY_MUTATED', diagnosis_json = json_set(diagnosis_json,
    '$.kind', 'HISTORY_MUTATED', '$.summary', 'History changed.', '$.wastedTokens', 9000, '$.wastedUsd', 0.027,
    '$.compaction.confidence', 'possible', '$.compaction.expected', json('false'),
    '$.compaction.evidenceGaps', json('["context_changed"]'), '$.compaction.recacheUsd', json('null')) WHERE turn_index = 2;`);
  db.close();
  return path;
}

function note(path: string) {
  const store = open(path);
  const t = store.getSessionTurns("p")[1];
  const out = { kind: t.diagnosis.kind, service: t.diagnosis.compaction?.prefixService, gaps: t.diagnosis.compaction?.evidenceGaps, lossKept: (t.diagnosis.wastedTokens ?? 0) > 0 };
  store.close();
  return out;
}

describe("R04: a historical service claim on an unconfirmed note is re-checked", () => {
  it("bounds that cannot hold the measured prompt: the claim is cleared, the ordinary loss kept", () => {
    expect(note(servedNote(usage(keptChanged, fitsChanged + 1)))).toEqual({ kind: "HISTORY_MUTATED", service: "unknown", gaps: ["context_changed"], lossKept: true });
  });

  it("a request body that is gone: the claim is cleared", () => {
    expect(note(servedNote(usage(keptChanged, fitsChanged), ""))).toEqual({ kind: "HISTORY_MUTATED", service: "unknown", gaps: ["context_changed"], lossKept: true });
  });

  it("control: a claim the rule still makes is kept", () => {
    expect(note(servedNote(usage(keptChanged, fitsChanged)))).toEqual({ kind: "HISTORY_MUTATED", service: "served", gaps: ["context_changed"], lossKept: true });
  });
});
