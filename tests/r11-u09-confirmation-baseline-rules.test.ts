import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import type { TokenUsage } from "../src/types.js";
import { openStore, useCleanups } from "./helpers/cleanup.js";
import { confirmedCompactionDb, fits, kept, usage } from "./helpers/recorded-compaction.js";

/**
 * Neon U09: re-checking a compaction an earlier 0.2 development build confirmed used the turn the row
 * named as its baseline without the checks every other comparison applies. A row whose own
 * generation did not complete stayed confirmed on disk, and so did one compared with a baseline that
 * failed, ran on another model, started after it, or comes after it in the session. Such a row now
 * loses its confirmation like any whose evidence does not hold.
 */

const cleanups = useCleanups();
const devDb = (curr: TokenUsage, opts?: { currBody?: string; attribution?: string }) => confirmedCompactionDb(cleanups, curr, opts);
const open = (path: string) => openStore(cleanups, path);

function confirmation(path: string, sql?: string) {
  if (sql) {
    const db = new DatabaseSync(path);
    db.exec(sql);
    db.close();
  }
  const store = open(path);
  const t = store.getSessionTurns("p").find((x) => x.diagnosis.prevTurnIndex !== undefined && x.diagnosis.compaction)!;
  const compactions = store.getSessionSummary("p")!.compactionCount;
  store.close();
  // What is on disk, not only what a read normalizes.
  const db = new DatabaseSync(path);
  const row = db.prepare("SELECT break_kind, json_extract(diagnosis_json, '$.compaction.confidence') AS c FROM turns WHERE id = ?").get(t.id) as { break_kind: string; c: string };
  db.close();
  return { kind: t.diagnosis.kind, confidence: t.diagnosis.compaction?.confidence, compactions, stored: [row.break_kind, row.c] };
}
const withdrawn = { kind: "NONE", confidence: "possible", compactions: 0, stored: ["NONE", "possible"] };

describe("U09: a historical confirmation is re-checked with the ordinary baseline rules", () => {
  it("a row whose own generation did not complete", () => {
    expect(confirmation(devDb(usage(kept, fits)), "UPDATE turns SET generation_status = 'unterminated' WHERE turn_index = 2;")).toEqual(withdrawn);
  });

  it("a baseline that failed", () => {
    expect(confirmation(devDb(usage(kept, fits)), "UPDATE turns SET status_code = 500, generation_status = NULL WHERE turn_index = 1;")).toEqual(withdrawn);
  });

  it("a baseline on another model", () => {
    expect(confirmation(devDb(usage(kept, fits)), "UPDATE turns SET model = 'claude-opus-4-1' WHERE turn_index = 1;")).toEqual(withdrawn);
  });

  it("a baseline that started after the row", () => {
    expect(confirmation(devDb(usage(kept, fits)), "UPDATE turns SET request_started_ms = request_started_ms + 60000 WHERE turn_index = 1;")).toEqual(withdrawn);
  });

  it("a baseline that comes after the row in the session", () => {
    expect(confirmation(devDb(usage(kept, fits)), "UPDATE turns SET turn_index = 3 WHERE turn_index = 1; UPDATE turns SET diagnosis_json = json_set(diagnosis_json, '$.prevTurnIndex', 3) WHERE turn_index = 2;")).toEqual(withdrawn);
  });

  it("control: an eligible baseline keeps the confirmation", () => {
    expect(confirmation(devDb(usage(kept, fits)))).toEqual({ kind: "COMPACTED", confidence: "confirmed", compactions: 1, stored: ["COMPACTED", "confirmed"] });
  });
});
