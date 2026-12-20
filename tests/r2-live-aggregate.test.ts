import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import type { TurnRecord } from "../src/types.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function turn(sessionId: string, turnIndex: number, timestampMs: number): Omit<TurnRecord, "id"> {
  return {
    sessionId,
    turnIndex,
    timestampMs,
    provider: "openai",
    endpoint: "/v1/chat/completions",
    model: "gpt-5.4",
    statusCode: 200,
    latencyMs: 10,
    healed: false,
    healChanges: [],
    usage: { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 1_000 },
    costUsd: null,
    diagnosis: { kind: turnIndex === 1 ? "FIRST_TURN" : "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 },
    rawRequestBody: `{"messages":[{"role":"user","content":"${turnIndex}"}]}`,
  };
}

describe("N10: live aggregates follow changes made by another connection", () => {
  it("a session deleted elsewhere is not served from the cache, and a reused ID starts fresh", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-live-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "kv.db");
    const a = new KvStore(dbPath);
    cleanups.push(() => a.close());
    a.createSession({ id: "s", label: "s", healed: false, createdAtMs: 1 });
    for (let i = 1; i <= 3; i++) a.recordTurn(turn("s", i, 1_000 + i));
    expect(a.getLiveSessionSummary("s")!.turnCount).toBe(3);

    const b = new KvStore(dbPath);
    let bOpen = true;
    cleanups.push(() => bOpen && b.close());
    expect(b.pruneSessionsOlderThan(1_000_000).sessionsDeleted).toBe(1);
    expect(a.getLiveSessionSummary("s")).toBeNull();

    b.createSession({ id: "s", label: "again", healed: false });
    b.recordTurn(turn("s", 1, 2_000_000));
    b.close();
    bOpen = false;
    const live = a.getLiveSessionSummary("s")!;
    expect(live.turnCount).toBe(1);
    expect(live.label).toBe("again");
  });

  it("an edit elsewhere that adds no row still refreshes the cached totals", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-live-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "kv.db");
    const a = new KvStore(dbPath);
    cleanups.push(() => a.close());
    for (let i = 1; i <= 2; i++) a.recordTurn(turn("s", i, 1_000 + i));
    expect(a.getLiveSessionSummary("s")!.breakCount).toBe(0);
    const raw = new DatabaseSync(dbPath);
    raw.exec("UPDATE turns SET break_kind = 'HISTORY_MUTATED' WHERE turn_index = 2");
    raw.close();
    expect(a.getLiveSessionSummary("s")!.breakCount).toBe(1);
  });
});
