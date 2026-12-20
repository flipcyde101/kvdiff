import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import { DAY, NOW, bodyMap } from "./helpers/prune-fixture.js";

const cli = resolve(process.cwd(), "dist", "cli.js");
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** Session "s": turns 1-2 are old, 3 is recent and diagnosed against 2; 4 is recent and against 3. */
function seed(dbPath: string): void {
  const store = new KvStore(dbPath);
  store.createSession({ id: "s", label: "s", healed: false, createdAtMs: NOW - 60 * DAY });
  const at = [NOW - 60 * DAY, NOW - 59 * DAY, NOW - 3_600_000, NOW - 1_800_000];
  for (let i = 1; i <= 4; i++) {
    store.recordTurn({
      sessionId: "s",
      turnIndex: i,
      timestampMs: at[i - 1],
      provider: "anthropic",
      endpoint: "/v1/messages",
      model: "claude-sonnet-4-5",
      statusCode: 200,
      latencyMs: 10,
      healed: false,
      healChanges: [],
      usage: { inputTokens: 900, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 1000 },
      costUsd: 0.001,
      diagnosis: {
        kind: i === 1 ? "FIRST_TURN" : "HISTORY_MUTATED",
        byteOffset: i === 1 ? null : 40,
        jsonPath: i === 1 ? null : "$.messages[0]",
        prevSnippet: i === 1 ? "" : `before ${i}`,
        currSnippet: i === 1 ? "" : `after ${i}`,
        prevTurnIndex: i === 1 ? null : i - 1,
        summary: `turn ${i}`,
        wastedUsd: 0.01,
        cacheHitRate: 0.1,
      },
      rawRequestBody: JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: `body ${i}` }] }),
    });
  }
  store.close();
}

function excerptMap(dbPath: string): Record<number, boolean> {
  const db = new DatabaseSync(dbPath);
  try {
    const rows = db
      .prepare(
        `SELECT turn_index, (COALESCE(json_extract(diagnosis_json,'$.prevSnippet'),'') != ''
           OR COALESCE(json_extract(diagnosis_json,'$.currSnippet'),'') != '') AS has
         FROM turns WHERE session_id = 's' ORDER BY turn_index`
      )
      .all() as Array<{ turn_index: number; has: number }>;
    return Object.fromEntries(rows.map((r) => [Number(r.turn_index), r.has === 1]));
  } finally {
    db.close();
  }
}

type BodiesResult = {
  dryRun: boolean;
  bodiesCleared: number;
  excerptsCleared: number;
  sessions: Array<{ sessionId: string; turnIndexes: number[] }>;
  excerptTurns: Array<{ sessionId: string; turnIndexes: number[] }>;
};

describe("prune --bodies-only: the preview names exactly the sets the run changes", () => {
  it("body and excerpt turn sets match between dry run, execution and the database", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-prune-sets-"));
    dirs.push(dir);
    const db = join(dir, "k.db");
    seed(db);
    const args = ["prune", "--bodies-only", "--older-than", "30d", "--keep", "0", "--db", db, "--json"];
    const preview = JSON.parse(execFileSync(process.execPath, [cli, ...args, "--dry-run"], { encoding: "utf8" })) as BodiesResult;
    expect(bodyMap(db, "s")).toEqual({ 1: true, 2: true, 3: true, 4: true });
    expect(excerptMap(db)).toEqual({ 1: false, 2: true, 3: true, 4: true });

    // Bodies of the two old turns; excerpts of turn 2 (its own body) and turn 3 (its baseline,
    // turn 2, loses its body) even though turn 3 keeps its own body. Turn 4 is untouched.
    expect(preview.sessions).toEqual([{ sessionId: "s", turnIndexes: [1, 2] }]);
    expect(preview.excerptTurns).toEqual([{ sessionId: "s", turnIndexes: [2, 3] }]);
    expect(preview).toMatchObject({ dryRun: true, bodiesCleared: 2, excerptsCleared: 2 });

    const real = JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" })) as BodiesResult;
    expect(real.sessions).toEqual(preview.sessions);
    expect(real.excerptTurns).toEqual(preview.excerptTurns);
    expect(real).toMatchObject({ dryRun: false, bodiesCleared: 2, excerptsCleared: 2 });

    const bodies = bodyMap(db, "s");
    const cleared = Object.keys(bodies).filter((k) => !bodies[Number(k)]).map(Number);
    expect(cleared).toEqual(preview.sessions[0].turnIndexes);
    expect(excerptMap(db)).toEqual({ 1: false, 2: false, 3: false, 4: true });
  });
});
