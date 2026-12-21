import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import type { CacheBreakKind, TurnRecord } from "../src/types.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function tmpDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-excerpt-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "kv.db");
}

function turn(sessionId: string, turnIndex: number, kind: CacheBreakKind = turnIndex === 1 ? "FIRST_TURN" : "HISTORY_MUTATED"): Omit<TurnRecord, "id"> {
  const first = kind === "FIRST_TURN";
  return {
    sessionId,
    turnIndex,
    timestampMs: 1_766_000_000_000 + turnIndex * 1_000,
    provider: "openai",
    endpoint: "/v1/chat/completions",
    model: "gpt-5.4",
    statusCode: 200,
    latencyMs: 10,
    healed: false,
    healChanges: [],
    usage: { inputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 1_000 },
    costUsd: null,
    diagnosis: {
      kind,
      byteOffset: first ? null : 12,
      jsonPath: first ? null : "$.messages[0]",
      prevSnippet: first ? "" : `secret before ${turnIndex}`,
      currSnippet: first ? "" : `secret after ${turnIndex}`,
      prevTurnIndex: first ? null : turnIndex - 1,
      summary: "",
      wastedUsd: 0,
      wastedTokens: 0,
      cacheHitRate: 0,
    },
    rawRequestBody: `{"messages":[{"role":"user","content":"${sessionId} ${turnIndex}"}]}`,
  };
}

function rawExec(dbPath: string, sql: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(sql);
  db.close();
}

describe("N15: pruning only touches excerpts cut from the bodies it clears", () => {
  it("a prune that selects nothing changes nothing elsewhere, and a real prune lists what it clears", () => {
    const dbPath = tmpDb();
    let store = new KvStore(dbPath);
    for (const s of ["a", "b"]) for (let i = 1; i <= 3; i++) store.recordTurn(turn(s, i));
    store.close();
    // An older kvdiff cleared b's turn 1 body without touching the excerpts that came from it.
    rawExec(dbPath, "UPDATE turns SET raw_request_body = '' WHERE session_id = 'b' AND turn_index = 1");
    store = new KvStore(dbPath);
    cleanups.push(() => store.close());
    const bBefore = store.getSessionTurns("b").map((t) => t.diagnosis.prevSnippet);

    const nothing = store.pruneBodies({ keepPerSession: 10, dryRun: true });
    expect(nothing).toMatchObject({ bodiesCleared: 0, excerptsCleared: 0, sessions: [], excerptTurns: [] });
    const nothingReal = store.pruneBodies({ keepPerSession: 10 });
    expect(nothingReal.excerptsCleared).toBe(0);
    expect(store.getSessionTurns("b").map((t) => t.diagnosis.prevSnippet)).toEqual(bBefore);

    // Keep only the newest body: a's turns 1-2 lose theirs; turn 2 (own body) and 3 (baseline 2) lose excerpts.
    const preview = store.pruneBodies({ keepPerSession: 1, cutoffMs: 1_766_000_000_000 + 2_500, dryRun: true });
    expect(preview.sessions).toEqual([
      { sessionId: "a", turnIndexes: [1, 2] },
      { sessionId: "b", turnIndexes: [2] },
    ]);
    expect(preview.excerptTurns).toEqual([
      { sessionId: "a", turnIndexes: [2, 3] },
      { sessionId: "b", turnIndexes: [2, 3] },
    ]);
    expect(preview.excerptsCleared).toBe(4);
    expect(store.getSessionTurns("a")[2].diagnosis.prevSnippet).toBe("secret before 3");
    const real = store.pruneBodies({ keepPerSession: 1, cutoffMs: 1_766_000_000_000 + 2_500 });
    expect(real.excerptTurns).toEqual(preview.excerptTurns);
    expect(store.getSessionTurns("a")[2].diagnosis).toMatchObject({ prevSnippet: "", currSnippet: "", excerptRedacted: "pruned" });
  });
});

describe("H5: historical excerpts whose body is gone are never returned", () => {
  it("withholds the excerpts of a turn whose own body is not stored", () => {
    const dbPath = tmpDb();
    const store = new KvStore(dbPath);
    store.recordTurn(turn("a", 1));
    store.recordTurn(turn("a", 2));
    store.close();
    rawExec(dbPath, "UPDATE turns SET raw_request_body = '', raw_request_body_gz = NULL, body_status = 'not_stored' WHERE turn_index = 2");
    const reopened = new KvStore(dbPath);
    cleanups.push(() => reopened.close());
    for (const t of [reopened.getSessionTurnSummaries("a")[1], reopened.getSessionTurns("a")[1]]) {
      expect(t.diagnosis.prevSnippet).toBe("");
      expect(t.diagnosis.currSnippet).toBe("");
      expect(t.diagnosis.excerptRedacted).toBe("privacy");
    }
  });

  it("the migration scrubs excerpts of legacy diagnoses that cannot be linked to a kept body", () => {
    const dbPath = tmpDb();
    const store = new KvStore(dbPath);
    for (let i = 1; i <= 3; i++) store.recordTurn(turn("a", i));
    for (let i = 1; i <= 3; i++) store.recordTurn(turn("keep", i));
    store.close();
    // As an older build left it (its rows carry no fingerprint version): turn 1's body pruned and
    // turn 3's diagnosis without prevTurnIndex.
    rawExec(
      dbPath,
      `UPDATE turns SET raw_request_body = '', raw_request_body_gz = NULL WHERE session_id = 'a' AND turn_index = 1;
       UPDATE turns SET diagnosis_json = json_remove(diagnosis_json, '$.prevTurnIndex') WHERE turn_index = 3;
       UPDATE turns SET fp_version = NULL;
       PRAGMA user_version = 2;`
    );
    const reopened = new KvStore(dbPath);
    cleanups.push(() => reopened.close());
    expect(reopened.getSessionTurns("a").map((t) => t.diagnosis.prevSnippet)).toEqual(["", "", ""]);
    // A session that kept every body keeps its excerpts.
    expect(reopened.getSessionTurns("keep").map((t) => t.diagnosis.prevSnippet)).toEqual(["", "secret before 2", "secret before 3"]);
  });
});

describe("prune --bodies-only --dry-run lists the excerpt-only turns it would clear (N6 with N15)", () => {
  it("prints them per session and returns them in JSON", () => {
    const dbPath = tmpDb();
    const store = new KvStore(dbPath);
    for (let i = 1; i <= 3; i++) store.recordTurn(turn("a", i));
    store.close();
    const cli = resolve(process.cwd(), "dist", "cli.js");
    const args = ["prune", "--bodies-only", "--keep", "1", "--dry-run", "--db", dbPath];
    const text = execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    expect(text).toContain("- a: bodies of turns 1, 2");
    expect(text).toContain("- a: excerpts of turns 2, 3");
    const json = JSON.parse(execFileSync(process.execPath, [cli, ...args, "--json"], { encoding: "utf8" })) as {
      excerptsCleared: number;
      excerptTurns: Array<{ sessionId: string; turnIndexes: number[] }>;
    };
    expect(json.excerptsCleared).toBe(2);
    expect(json.excerptTurns).toEqual([{ sessionId: "a", turnIndexes: [2, 3] }]);
  });
});
