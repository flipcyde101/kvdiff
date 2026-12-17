import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { CacheDiagnosis, ProviderKind, SessionSummary, TokenUsage, TurnRecord, TurnSummary } from "./types.js";
import { extractConversationFingerprint, type ConversationFingerprint } from "./diff/thread.js";
import { estimateCost } from "./pricing.js";

const GZIP_MIN_BYTES = 256;
const MAX_DECOMPRESSED_BODY_BYTES = 32 * 1024 * 1024;

interface RawTurnSummaryRow {
  id: number;
  session_id: string;
  turn_index: number;
  timestamp_ms: number;
  provider: string;
  endpoint: string;
  model: string;
  status_code: number;
  latency_ms: number;
  healed: number;
  heal_changes_json: string;
  usage_json: string;
  cost_usd: number;
  diagnosis_json: string;
}

interface RawTurnRow extends RawTurnSummaryRow {
  raw_request_body: string;
  raw_request_body_gz?: Uint8Array | null;
}

interface RawSessionAggRow {
  id: string;
  label: string;
  command: string | null;
  healed: number;
  created_at_ms: number;
  turn_count: number;
  avg_cache_hit_rate: number | null;
  weighted_cache_read_tokens: number | null;
  weighted_total_prompt_tokens: number | null;
  total_cost_usd: number | null;
  total_wasted_usd: number | null;
  total_wasted_tokens: number | null;
  total_wasted_ms: number | null;
  break_count: number | null;
  cache_read_cost_usd: number | null;
  cache_write_cost_usd: number | null;
  uncached_input_cost_usd: number | null;
}

export class KvStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        command TEXT,
        healed INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        provider TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        model TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        healed INTEGER NOT NULL DEFAULT 0,
        heal_changes_json TEXT NOT NULL,
        usage_json TEXT NOT NULL,
        cost_usd REAL NOT NULL,
        cache_hit_rate REAL NOT NULL,
        wasted_usd REAL NOT NULL,
        break_kind TEXT NOT NULL,
        diagnosis_json TEXT NOT NULL,
        raw_request_body TEXT NOT NULL,
        raw_request_body_gz BLOB,
        explicit_key TEXT,
        first_user_hash TEXT,
        system_hash TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        cache_read_cost_usd REAL NOT NULL DEFAULT 0,
        cache_write_cost_usd REAL NOT NULL DEFAULT 0,
        uncached_input_cost_usd REAL NOT NULL DEFAULT 0,
        FOREIGN KEY (session_id) REFERENCES sessions(id)
      );

      CREATE INDEX IF NOT EXISTS idx_turns_session_turn
        ON turns (session_id, turn_index);
    `);

    this.migrateTurnsTable();

    if (dbPath !== ":memory:" && process.platform !== "win32") {
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        // best-effort POSIX file permission tightening
      }
    }
  }

  private migrateTurnsTable(): void {
    const cols = this.db.prepare("PRAGMA table_info(turns)").all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("raw_request_body_gz")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN raw_request_body_gz BLOB;");
    }
    if (!existing.has("explicit_key")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN explicit_key TEXT;");
    }
    if (!existing.has("first_user_hash")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN first_user_hash TEXT;");
    }
    if (!existing.has("system_hash")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN system_hash TEXT;");
    }
    if (!existing.has("message_count")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0;");
    }
    if (!existing.has("cache_read_cost_usd")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN cache_read_cost_usd REAL NOT NULL DEFAULT 0;");
    }
    if (!existing.has("cache_write_cost_usd")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN cache_write_cost_usd REAL NOT NULL DEFAULT 0;");
    }
    if (!existing.has("uncached_input_cost_usd")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN uncached_input_cost_usd REAL NOT NULL DEFAULT 0;");
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_turns_session_first_user
        ON turns (session_id, first_user_hash, turn_index DESC);
      CREATE INDEX IF NOT EXISTS idx_turns_session_explicit_key
        ON turns (session_id, explicit_key, turn_index DESC);
      CREATE INDEX IF NOT EXISTS idx_turns_session_system_hash
        ON turns (session_id, provider, system_hash, turn_index DESC);
    `);
  }

  createSession(meta: { id?: string; label: string; command?: string; healed: boolean; createdAtMs?: number }): SessionSummary {
    const id = meta.id ?? randomUUID().slice(0, 12);
    const createdAtMs = meta.createdAtMs ?? Date.now();
    this.db
      .prepare("INSERT OR IGNORE INTO sessions (id, label, command, healed, created_at_ms) VALUES (?, ?, ?, ?, ?)")
      .run(id, meta.label, meta.command ?? null, meta.healed ? 1 : 0, createdAtMs);

    return {
      id,
      label: meta.label,
      command: meta.command ?? null,
      healed: meta.healed,
      createdAtMs,
      turnCount: 0,
      avgCacheHitRate: 0,
      totalCostUsd: 0,
      totalWastedUsd: 0,
      totalWastedTokens: 0,
      totalWastedMs: 0,
      breakCount: 0,
    };
  }

  ensureSession(id: string, label: string, healed = false): void {
    this.db
      .prepare("INSERT OR IGNORE INTO sessions (id, label, command, healed, created_at_ms) VALUES (?, ?, NULL, ?, ?)")
      .run(id, label, healed ? 1 : 0, Date.now());
  }

  recordTurn(
    turn: Omit<TurnRecord, "id">,
    fingerprint?: ConversationFingerprint,
    options?: { storeBody?: boolean; ttl1h?: boolean }
  ): TurnRecord {
    const fp =
      fingerprint ??
      extractConversationFingerprint(turn.provider, Buffer.from(turn.rawRequestBody, "utf8"));
    const costBreakdown = estimateCost(turn.model, turn.usage, 0, {
      provider: turn.provider,
      ttl1h: options?.ttl1h,
    });
    const persistBody = options?.storeBody !== false;
    const rawBuf = persistBody ? Buffer.from(turn.rawRequestBody, "utf8") : Buffer.alloc(0);
    const useGz = persistBody && rawBuf.length >= GZIP_MIN_BYTES;
    const storedPlain = !persistBody || useGz ? "" : turn.rawRequestBody;
    const storedGz = useGz ? gzipSync(rawBuf, { level: 1 }) : null;

    this.ensureSession(turn.sessionId, turn.sessionId, turn.healed);
    const stmt = this.db.prepare(`
      INSERT INTO turns (
        session_id, turn_index, timestamp_ms, provider, endpoint, model,
        status_code, latency_ms, healed, heal_changes_json, usage_json,
        cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json,
        raw_request_body, raw_request_body_gz,
        explicit_key, first_user_hash, system_hash, message_count,
        cache_read_cost_usd, cache_write_cost_usd, uncached_input_cost_usd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const res = stmt.run(
      turn.sessionId,
      turn.turnIndex,
      turn.timestampMs,
      turn.provider,
      turn.endpoint,
      turn.model,
      turn.statusCode,
      turn.latencyMs,
      turn.healed ? 1 : 0,
      JSON.stringify(turn.healChanges),
      JSON.stringify(turn.usage),
      turn.costUsd,
      turn.diagnosis.cacheHitRate,
      turn.diagnosis.wastedUsd,
      turn.diagnosis.kind,
      JSON.stringify(turn.diagnosis),
      storedPlain,
      storedGz,
      fp.explicitKey,
      fp.firstUserHash,
      fp.systemHash,
      fp.messageCount,
      costBreakdown.cacheReadCostUsd,
      costBreakdown.cacheWriteCostUsd,
      costBreakdown.inputCostUsd
    );

    return {
      id: Number(res.lastInsertRowid),
      ...turn,
    };
  }

  /**
   * Atomically selects the baseline turn, runs the caller's builder to produce diagnosis/cost,
   * assigns the next sequential turnIndex, and inserts the turn inside one SQLite transaction.
   */
  recordTurnAtomic(
    sessionId: string,
    provider: ProviderKind,
    fingerprint: ConversationFingerprint,
    buildTurn: (prevTurn: TurnRecord | null, turnIndex: number) => Omit<TurnRecord, "id">,
    options?: { storeBody?: boolean; ttl1h?: boolean }
  ): TurnRecord {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const prevTurn = this.findBaselineTurn(sessionId, provider, fingerprint);
      const turnIndex = this.getNextTurnIndex(sessionId);
      const built = buildTurn(prevTurn, turnIndex);
      const saved = this.recordTurn(built, fingerprint, options);
      this.db.exec("COMMIT");
      return saved;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error if transaction already closed
      }
      throw err;
    }
  }

  findBaselineTurn(
    sessionId: string,
    provider: ProviderKind,
    fp: ConversationFingerprint
  ): TurnRecord | null {
    const selectPrefix = `
      SELECT
        id, session_id, turn_index, timestamp_ms, provider, endpoint, model,
        status_code, latency_ms, healed, heal_changes_json, usage_json,
        cost_usd, diagnosis_json, raw_request_body, raw_request_body_gz
      FROM turns
      WHERE session_id = ? AND status_code >= 200 AND status_code < 300
        AND break_kind != 'USAGE_UNAVAILABLE'
    `;

    // 1. Explicit cache routing key (e.g. OpenAI prompt_cache_key)
    if (fp.explicitKey) {
      const row = this.db
        .prepare(`${selectPrefix} AND explicit_key = ? ORDER BY turn_index DESC, id DESC LIMIT 1`)
        .get(sessionId, fp.explicitKey) as unknown as RawTurnRow | undefined;
      if (row) return hydrateTurn(row);
    }

    // 2. Matching first user message hash (links normal follow-ups, volatile system prompts, and model switches
    //    while isolating concurrent subagents and background helper calls).
    if (fp.firstUserHash) {
      const row = this.db
        .prepare(`${selectPrefix} AND first_user_hash = ? ORDER BY turn_index DESC, id DESC LIMIT 1`)
        .get(sessionId, fp.firstUserHash) as unknown as RawTurnRow | undefined;
      if (row) return hydrateTurn(row);
    }

    // 3. Empty-history requests (e.g. messages: [] or previous_response_id continuations)
    if (!fp.firstUserHash) {
      if (fp.systemHash) {
        const row = this.db
          .prepare(`${selectPrefix} AND provider = ? AND system_hash = ? ORDER BY turn_index DESC, id DESC LIMIT 1`)
          .get(sessionId, provider, fp.systemHash) as unknown as RawTurnRow | undefined;
        if (row) return hydrateTurn(row);
      }
      const row = this.db
        .prepare(`${selectPrefix} AND provider = ? AND first_user_hash IS NULL ORDER BY turn_index DESC, id DESC LIMIT 1`)
        .get(sessionId, provider) as unknown as RawTurnRow | undefined;
      if (row) return hydrateTurn(row);
    }

    // 4. Multi-turn continuation whose first message was compacted/rewritten while keeping the same system prompt.
    //    Single-message turns with a new firstUserHash are treated as fresh conversations (e.g. subagents).
    if (fp.firstUserHash && fp.systemHash && fp.messageCount > 1) {
      const row = this.db
        .prepare(`${selectPrefix} AND provider = ? AND system_hash = ? ORDER BY turn_index DESC, id DESC LIMIT 1`)
        .get(sessionId, provider, fp.systemHash) as unknown as RawTurnRow | undefined;
      if (row) return hydrateTurn(row);
    }

    return null;
  }

  getSessionSummary(sessionId: string): SessionSummary | null {
    const row = this.db
      .prepare(`
        SELECT
          s.id,
          s.label,
          s.command,
          s.healed,
          s.created_at_ms,
          COUNT(t.id) AS turn_count,
          AVG(CASE WHEN t.turn_index > 1 AND t.break_kind != 'USAGE_UNAVAILABLE' THEN t.cache_hit_rate END) AS avg_cache_hit_rate,
          SUM(CASE WHEN t.turn_index > 1 AND t.break_kind != 'USAGE_UNAVAILABLE' THEN COALESCE(json_extract(t.usage_json, '$.cacheReadTokens'), 0) ELSE 0 END) AS weighted_cache_read_tokens,
          SUM(CASE WHEN t.turn_index > 1 AND t.break_kind != 'USAGE_UNAVAILABLE' THEN COALESCE(json_extract(t.usage_json, '$.totalPromptTokens'), 0) ELSE 0 END) AS weighted_total_prompt_tokens,
          SUM(t.cost_usd) AS total_cost_usd,
          SUM(t.wasted_usd) AS total_wasted_usd,
          SUM(COALESCE(json_extract(t.diagnosis_json, '$.wastedTokens'), 0)) AS total_wasted_tokens,
          SUM(COALESCE(json_extract(t.diagnosis_json, '$.wastedMs'), 0)) AS total_wasted_ms,
          SUM(CASE WHEN t.break_kind NOT IN ('NONE', 'FIRST_TURN', 'USAGE_UNAVAILABLE') THEN 1 ELSE 0 END) AS break_count,
          SUM(t.cache_read_cost_usd) AS cache_read_cost_usd,
          SUM(t.cache_write_cost_usd) AS cache_write_cost_usd,
          SUM(t.uncached_input_cost_usd) AS uncached_input_cost_usd
        FROM sessions s
        LEFT JOIN turns t ON t.session_id = s.id
        WHERE s.id = ?
        GROUP BY s.id
      `)
      .get(sessionId) as unknown as RawSessionAggRow | undefined;

    if (!row) return null;
    return hydrateSessionSummary(row);
  }

  listSessions(): SessionSummary[] {
    const rows = this.db
      .prepare(`
        SELECT
          s.id,
          s.label,
          s.command,
          s.healed,
          s.created_at_ms,
          COUNT(t.id) AS turn_count,
          AVG(CASE WHEN t.turn_index > 1 AND t.break_kind != 'USAGE_UNAVAILABLE' THEN t.cache_hit_rate END) AS avg_cache_hit_rate,
          SUM(CASE WHEN t.turn_index > 1 AND t.break_kind != 'USAGE_UNAVAILABLE' THEN COALESCE(json_extract(t.usage_json, '$.cacheReadTokens'), 0) ELSE 0 END) AS weighted_cache_read_tokens,
          SUM(CASE WHEN t.turn_index > 1 AND t.break_kind != 'USAGE_UNAVAILABLE' THEN COALESCE(json_extract(t.usage_json, '$.totalPromptTokens'), 0) ELSE 0 END) AS weighted_total_prompt_tokens,
          SUM(t.cost_usd) AS total_cost_usd,
          SUM(t.wasted_usd) AS total_wasted_usd,
          SUM(COALESCE(json_extract(t.diagnosis_json, '$.wastedTokens'), 0)) AS total_wasted_tokens,
          SUM(COALESCE(json_extract(t.diagnosis_json, '$.wastedMs'), 0)) AS total_wasted_ms,
          SUM(CASE WHEN t.break_kind NOT IN ('NONE', 'FIRST_TURN', 'USAGE_UNAVAILABLE') THEN 1 ELSE 0 END) AS break_count,
          SUM(t.cache_read_cost_usd) AS cache_read_cost_usd,
          SUM(t.cache_write_cost_usd) AS cache_write_cost_usd,
          SUM(t.uncached_input_cost_usd) AS uncached_input_cost_usd
        FROM sessions s
        LEFT JOIN turns t ON t.session_id = s.id
        GROUP BY s.id
        ORDER BY s.created_at_ms DESC
      `)
      .all() as unknown as RawSessionAggRow[];

    return rows.map(hydrateSessionSummary);
  }

  getSessionTurnSummaries(sessionId: string): TurnSummary[] {
    const rows = this.db
      .prepare(`
        SELECT
          id, session_id, turn_index, timestamp_ms, provider, endpoint, model,
          status_code, latency_ms, healed, heal_changes_json, usage_json,
          cost_usd, diagnosis_json
        FROM turns
        WHERE session_id = ?
        ORDER BY turn_index ASC, id ASC
      `)
      .all(sessionId) as unknown as RawTurnSummaryRow[];

    return rows.map(hydrateTurnSummary);
  }

  getSessionTurns(sessionId: string): TurnRecord[] {
    const rows = this.db
      .prepare(`
        SELECT
          id, session_id, turn_index, timestamp_ms, provider, endpoint, model,
          status_code, latency_ms, healed, heal_changes_json, usage_json,
          cost_usd, diagnosis_json, raw_request_body, raw_request_body_gz
        FROM turns
        WHERE session_id = ?
        ORDER BY turn_index ASC, id ASC
      `)
      .all(sessionId) as unknown as RawTurnRow[];

    return rows.map(hydrateTurn);
  }

  getLastTurn(sessionId: string, model?: string): TurnRecord | null {
    const row = model
      ? (this.db
          .prepare(`
            SELECT
              id, session_id, turn_index, timestamp_ms, provider, endpoint, model,
              status_code, latency_ms, healed, heal_changes_json, usage_json,
              cost_usd, diagnosis_json, raw_request_body, raw_request_body_gz
            FROM turns
            WHERE session_id = ? AND model = ? AND status_code >= 200 AND status_code < 300
            ORDER BY turn_index DESC, id DESC
            LIMIT 1
          `)
          .get(sessionId, model) as unknown as RawTurnRow | undefined)
      : (this.db
          .prepare(`
            SELECT
              id, session_id, turn_index, timestamp_ms, provider, endpoint, model,
              status_code, latency_ms, healed, heal_changes_json, usage_json,
              cost_usd, diagnosis_json, raw_request_body, raw_request_body_gz
            FROM turns
            WHERE session_id = ?
            ORDER BY turn_index DESC, id DESC
            LIMIT 1
          `)
          .get(sessionId) as unknown as RawTurnRow | undefined);

    return row ? hydrateTurn(row) : null;
  }

  /** Delete sessions (and their turns) created before `cutoffMs`. */
  pruneSessionsOlderThan(cutoffMs: number): { sessionsDeleted: number; turnsDeleted: number } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const turnsRes = this.db
        .prepare("DELETE FROM turns WHERE session_id IN (SELECT id FROM sessions WHERE created_at_ms < ?)")
        .run(cutoffMs);
      const sessRes = this.db
        .prepare("DELETE FROM sessions WHERE created_at_ms < ?")
        .run(cutoffMs);
      this.db.exec("COMMIT");
      return {
        sessionsDeleted: Number(sessRes.changes ?? 0),
        turnsDeleted: Number(turnsRes.changes ?? 0),
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /** Clear stored raw request bodies for older turns while preserving metadata, snippets, and metrics. */
  pruneBodiesKeepRecent(keepPerSession = 2): { bodiesCleared: number } {
    const res = this.db
      .prepare(`
        UPDATE turns
        SET raw_request_body = '', raw_request_body_gz = NULL
        WHERE (length(raw_request_body) > 0 OR raw_request_body_gz IS NOT NULL)
          AND id NOT IN (
            SELECT id FROM (
              SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY turn_index DESC, id DESC) AS rn
              FROM turns
            ) WHERE rn <= ?
          )
      `)
      .run(Math.max(0, keepPerSession));
    return { bodiesCleared: Number(res.changes ?? 0) };
  }

  vacuum(): void {
    this.db.exec("VACUUM;");
  }

  getNextTurnIndex(sessionId: string): number {
    const row = this.db
      .prepare("SELECT MAX(turn_index) AS max_turn FROM turns WHERE session_id = ?")
      .get(sessionId) as { max_turn: number | null } | undefined;
    return Number(row?.max_turn ?? 0) + 1;
  }

  close(): void {
    this.db.close();
  }
}

function hydrateSessionSummary(r: RawSessionAggRow): SessionSummary {
  const avgHit = Number(r.avg_cache_hit_rate ?? 0);
  const wRead = Number(r.weighted_cache_read_tokens ?? 0);
  const wTotal = Number(r.weighted_total_prompt_tokens ?? 0);
  const weightedCacheHitRate = wTotal > 0 ? Math.min(1, Math.max(0, wRead / wTotal)) : avgHit;

  return {
    id: r.id,
    label: r.label,
    command: r.command,
    healed: r.healed === 1,
    createdAtMs: r.created_at_ms,
    turnCount: Number(r.turn_count ?? 0),
    avgCacheHitRate: avgHit,
    weightedCacheHitRate,
    totalCostUsd: Number(r.total_cost_usd ?? 0),
    totalWastedUsd: Number(r.total_wasted_usd ?? 0),
    totalWastedTokens: Number(r.total_wasted_tokens ?? 0),
    totalWastedMs: Number(r.total_wasted_ms ?? 0),
    breakCount: Number(r.break_count ?? 0),
    cacheReadCostUsd: Number(r.cache_read_cost_usd ?? 0),
    cacheWriteCostUsd: Number(r.cache_write_cost_usd ?? 0),
    uncachedInputCostUsd: Number(r.uncached_input_cost_usd ?? 0),
  };
}

function hydrateTurnSummary(row: RawTurnSummaryRow): TurnSummary {
  return {
    id: Number(row.id),
    sessionId: row.session_id,
    turnIndex: Number(row.turn_index),
    timestampMs: Number(row.timestamp_ms),
    provider: row.provider as ProviderKind,
    endpoint: row.endpoint,
    model: row.model,
    statusCode: Number(row.status_code),
    latencyMs: Number(row.latency_ms),
    healed: row.healed === 1,
    healChanges: JSON.parse(row.heal_changes_json) as string[],
    usage: JSON.parse(row.usage_json) as TokenUsage,
    costUsd: Number(row.cost_usd),
    diagnosis: JSON.parse(row.diagnosis_json) as CacheDiagnosis,
  };
}

function hydrateRawBody(row: RawTurnRow): string {
  if (row.raw_request_body_gz && row.raw_request_body_gz.byteLength > 0) {
    try {
      return gunzipSync(Buffer.from(row.raw_request_body_gz), {
        maxOutputLength: MAX_DECOMPRESSED_BODY_BYTES,
      }).toString("utf8");
    } catch {
      return row.raw_request_body;
    }
  }
  return row.raw_request_body;
}

function hydrateTurn(row: RawTurnRow): TurnRecord {
  return {
    ...hydrateTurnSummary(row),
    rawRequestBody: hydrateRawBody(row),
  };
}
