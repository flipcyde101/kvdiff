import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../../src/store.js";

export const DAY = 86_400_000;
export const NOW = Date.now();

export function addTurn(
  store: KvStore,
  sessionId: string,
  turnIndex: number,
  timestampMs: number,
  opts: { storeBody?: boolean } = {}
): void {
  store.recordTurn(
    {
      sessionId,
      turnIndex,
      timestampMs,
      provider: "openai",
      endpoint: "/v1/responses",
      model: "gpt-5",
      statusCode: 200,
      latencyMs: 10,
      healed: false,
      healChanges: [],
      usage: { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 1000 },
      costUsd: 0.001,
      diagnosis: {
        kind: turnIndex === 1 ? "FIRST_TURN" : "NONE",
        byteOffset: null,
        jsonPath: null,
        prevSnippet: "",
        currSnippet: "",
        summary: `turn ${turnIndex}`,
        wastedUsd: 0,
        cacheHitRate: 0.9,
      },
      rawRequestBody: JSON.stringify({ model: "gpt-5", input: `${sessionId} body ${turnIndex}` }),
    },
    undefined,
    { storeBody: opts.storeBody }
  );
}

/** Returns turn_index -> whether a body is stored, read straight from SQLite. */
export function bodyMap(dbPath: string, sessionId: string): Record<number, boolean> {
  const db = new DatabaseSync(dbPath);
  try {
    const rows = db
      .prepare(
        `SELECT turn_index,
                (length(raw_request_body) > 0 OR coalesce(length(raw_request_body_gz), 0) > 0) AS has_body
         FROM turns WHERE session_id = ? ORDER BY turn_index`
      )
      .all(sessionId) as Array<{ turn_index: number; has_body: number }>;
    return Object.fromEntries(rows.map((r) => [Number(r.turn_index), r.has_body === 1]));
  } finally {
    db.close();
  }
}

export function snapshot(dbPath: string): unknown {
  const db = new DatabaseSync(dbPath);
  try {
    return {
      sessions: db.prepare("SELECT * FROM sessions ORDER BY id").all(),
      turns: db.prepare("SELECT * FROM turns ORDER BY id").all(),
    };
  } finally {
    db.close();
  }
}

/**
 * Fixture:
 *  - "old": created 60d ago, all 3 turns 60d ago            -> stale
 *  - "revived": created 60d ago, turns at 60d, 59d, and 1h ago -> recently active
 *  - "fresh": created today, turns today                      -> recent
 */
export function seedMixedAges(dbPath: string): void {
  const store = new KvStore(dbPath);
  store.createSession({ id: "old", label: "old", healed: false, createdAtMs: NOW - 60 * DAY });
  for (let i = 1; i <= 3; i++) addTurn(store, "old", i, NOW - 60 * DAY + i * 1000);

  store.createSession({ id: "revived", label: "revived", healed: false, createdAtMs: NOW - 60 * DAY });
  addTurn(store, "revived", 1, NOW - 60 * DAY);
  addTurn(store, "revived", 2, NOW - 59 * DAY);
  addTurn(store, "revived", 3, NOW - 3_600_000);

  store.createSession({ id: "fresh", label: "fresh", healed: false, createdAtMs: NOW - 60_000 });
  for (let i = 1; i <= 3; i++) addTurn(store, "fresh", i, NOW - 60_000 + i * 1000);
  store.close();
}
