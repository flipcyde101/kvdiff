import { describe, it, expect, afterEach, vi } from "vitest";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { main } from "../src/cli.js";
import type { CacheDiagnosis, TurnRecord } from "../src/types.js";

// Unique markers placed right where the two prompts differ, so a diagnosis excerpt would contain them.
const MARK_A = "PRIVMARK_ALPHA_5c1e";
const MARK_B = "PRIVMARK_BRAVO_9d27";
const MARK_USER = "PRIVMARK_USER_33af";
const MARKERS = [MARK_A, MARK_B, MARK_USER];

function startUpstream(): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        // No cache reads on the second turn, so it is diagnosed as a break with a located byte.
        res.end(
          JSON.stringify({
            usage: { input_tokens: 3000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 },
          })
        );
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("bad addr");
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

/** Every value in every column of every table, as text (BLOBs both raw and, when gzip, inflated). */
function dumpDatabase(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    const out: string[] = [];
    for (const { name } of tables) {
      for (const row of db.prepare(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>) {
        for (const v of Object.values(row)) {
          if (v instanceof Uint8Array) {
            const buf = Buffer.from(v);
            out.push(buf.toString("latin1"));
            try {
              out.push(gunzipSync(buf).toString("utf8"));
            } catch {
              // not gzip
            }
          } else {
            out.push(String(v));
          }
        }
      }
    }
    return out.join("\n");
  } finally {
    db.close();
  }
}

/** Raw bytes of the database file and its WAL/SHM side files. */
function rawDbBytes(dbPath: string): string {
  return ["", "-wal", "-shm"]
    .map((suffix) => dbPath + suffix)
    .filter((p) => existsSync(p))
    .map((p) => readFileSync(p).toString("latin1"))
    .join("\n");
}

function expectNoMarkers(label: string, text: string, markers = MARKERS): void {
  for (const m of markers) expect(text, `${label} leaked ${m}`).not.toContain(m);
}

async function runTwoDifferingTurns(noStoreBody: boolean, dbPath: string) {
  const upstream = await startUpstream();
  const store = new KvStore(dbPath);
  const proxy = await createProxyServer({
    store,
    port: 0,
    heal: false,
    noStoreBody,
    defaultSessionId: "s-priv",
    upstreamAnthropic: upstream.url,
  });
  const auth = { authorization: `Bearer ${proxy.accessToken}` };

  const sse: string[] = [];
  const sseReq = http.get(`${proxy.url}/__kvdiff/api/events`, { headers: auth });
  await new Promise<void>((resolve) => {
    sseReq.on("response", (res) => {
      res.on("data", (c: Buffer) => {
        sse.push(c.toString("utf8"));
        if (sse.join("").includes('"type":"connected"')) resolve();
      });
    });
  });

  const turnsSeen = () => sse.join("").split('"type":"turn"').length - 1;
  for (const system of [`Policy text: ${MARK_A} applies to every reply.`, `Policy text: ${MARK_B} applies to every reply.`]) {
    const resp = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        system,
        messages: [{ role: "user", content: `Question ${MARK_USER}` }],
      }),
    });
    expect(resp.status).toBe(200);
    await resp.text();
  }
  // Wait for both SSE turn events instead of a fixed sleep.
  for (let i = 0; i < 200 && turnsSeen() < 2; i++) await new Promise((r) => setTimeout(r, 10));
  expect(turnsSeen()).toBe(2);

  const sessionsApi = await (await fetch(`${proxy.url}/__kvdiff/api/sessions`, { headers: auth })).text();
  const turnsApi = await (await fetch(`${proxy.url}/__kvdiff/api/sessions/s-priv/turns`, { headers: auth })).text();

  sseReq.destroy();
  await proxy.close();
  await new Promise<void>((r) => upstream.server.close(() => r()));
  return { store, sse: sse.join(""), sessionsApi, turnsApi };
}

async function reportJson(dbPath: string): Promise<string> {
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await main(["report", "s-priv", "--json", "--db", dbPath], {});
    return spy.mock.calls.map((c) => String(c[0])).join("\n");
  } finally {
    spy.mockRestore();
  }
}

describe("H5: privacy mode and pruning never keep prompt excerpts", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });
  const tempDb = () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-priv-"));
    dirs.push(dir);
    return join(dir, "kvdiff.db");
  };

  it("control: without --no-store-body the same two prompts do produce excerpts containing the markers", async () => {
    const dbPath = tempDb();
    const { store, turnsApi } = await runTwoDifferingTurns(false, dbPath);
    store.close();
    expect(turnsApi).toContain(MARK_A);
    expect(turnsApi).toContain(MARK_B);
  });

  it("--no-store-body keeps markers out of SQLite (every column and raw file bytes), HTTP, SSE and report --json", async () => {
    const dbPath = tempDb();
    const { store, sse, sessionsApi, turnsApi } = await runTwoDifferingTurns(true, dbPath);

    // The diagnosis still says where and what broke.
    const turns = store.getSessionTurnSummaries("s-priv");
    expect(turns).toHaveLength(2);
    const d = turns[1].diagnosis;
    expect(d.kind).toBe("VOLATILE_SYSTEM");
    expect(d.jsonPath).toBe("$.system");
    expect(typeof d.byteOffset).toBe("number");
    expect(d.prevTurnIndex).toBe(1);
    expect(d.prevSnippet).toBe("");
    expect(d.currSnippet).toBe("");
    expect(d.excerptRedacted).toBe("privacy");
    expect(turns[1].usage.totalPromptTokens).toBeGreaterThan(0);

    expectNoMarkers("SSE", sse);
    expectNoMarkers("GET /sessions", sessionsApi);
    expectNoMarkers("GET /turns", turnsApi);
    expect(turnsApi).toContain('"excerptRedacted":"privacy"');
    expectNoMarkers("SQLite columns", dumpDatabase(dbPath));
    expectNoMarkers("SQLite file bytes (open)", rawDbBytes(dbPath));
    store.close();
    expectNoMarkers("SQLite file bytes (closed)", rawDbBytes(dbPath));
    expectNoMarkers("report --json", await reportJson(dbPath));
  });

  it("recordTurn with storeBody=false redacts excerpts even when the caller passes them", () => {
    const dbPath = tempDb();
    const store = new KvStore(dbPath);
    const saved = store.recordTurn(turnFixture("s-priv", 1, `x ${MARK_A}`, `curr ${MARK_A}`, `prev ${MARK_B}`), undefined, {
      storeBody: false,
    });
    expect(saved.diagnosis.prevSnippet).toBe("");
    expect(saved.diagnosis.currSnippet).toBe("");
    expect(saved.diagnosis.excerptRedacted).toBe("privacy");
    store.close();
    expectNoMarkers("SQLite columns", dumpDatabase(dbPath));
    expectNoMarkers("SQLite file bytes", rawDbBytes(dbPath));
  });

  it("pruning bodies also clears excerpts taken from those bodies, in the turn and in the turn that used it as baseline", () => {
    const dbPath = tempDb();
    const store = new KvStore(dbPath);
    const marks = ["PRUNEMARK_1_aa", "PRUNEMARK_2_bb", "PRUNEMARK_3_cc", "PRUNEMARK_4_dd"];
    for (let i = 0; i < 4; i++) {
      store.recordTurn(
        turnFixture("s-prune", i + 1, `body ${marks[i]}`, `curr ${marks[i]}`, i > 0 ? `prev ${marks[i - 1]}` : "", i > 0 ? i : null)
      );
    }
    // Another session is unaffected.
    store.recordTurn(turnFixture("s-other", 1, "other OTHERMARK_zz", "curr OTHERMARK_zz", ""));

    const preview = store.pruneBodies({ keepPerSession: 2, dryRun: true });
    expect(preview.bodiesCleared).toBe(2);
    expect(preview.excerptsCleared).toBe(3);
    expect(dumpDatabase(dbPath)).toContain(marks[0]);

    const res = store.pruneBodies({ keepPerSession: 2 });
    expect(res.bodiesCleared).toBe(2);
    expect(res.excerptsCleared).toBe(3);
    store.vacuum();

    const turns = store.getSessionTurnSummaries("s-prune");
    expect(turns.map((t) => t.diagnosis.excerptRedacted ?? null)).toEqual(["pruned", "pruned", "pruned", null]);
    expect(turns[3].diagnosis.prevSnippet).toContain(marks[2]);
    expect(turns[3].diagnosis.currSnippet).toContain(marks[3]);
    // Metadata survives.
    expect(turns[2].diagnosis.jsonPath).toBe("$.system");
    expect(turns[2].diagnosis.byteOffset).toBe(12);

    // An excerpt survives only while both bodies it came from are still stored.
    store.close();
    const dump = dumpDatabase(dbPath);
    expectNoMarkers("pruned SQLite columns", dump, [marks[0], marks[1]]);
    expectNoMarkers("pruned SQLite file bytes", rawDbBytes(dbPath), [marks[0], marks[1]]);
    expect(dump).toContain("OTHERMARK_zz");

    // A second run has nothing left to clear.
    const again = new KvStore(dbPath);
    expect(again.pruneBodies({ keepPerSession: 2 }).excerptsCleared).toBe(0);
    again.close();
  });

  it("opening scrubs excerpts left in body-less rows by older versions (legacy privacy mode)", () => {
    const dbPath = tempDb();
    const store = new KvStore(dbPath);
    store.recordTurn(turnFixture("s-legacy", 1, "b", `curr ${MARK_A}`, ""));
    store.close();
    // Simulate a pre-fix privacy-mode row written by an older build: body empty, excerpt kept, no
    // fingerprint version. (Pruning no longer touches rows it does not clear: N15.)
    const raw = new DatabaseSync(dbPath);
    raw.exec("UPDATE turns SET raw_request_body = '', raw_request_body_gz = NULL, fp_version = NULL");
    raw.close();
    expect(dumpDatabase(dbPath)).toContain(MARK_A);

    const again = new KvStore(dbPath);
    expect(again.pruneBodies({ keepPerSession: 2 }).excerptsCleared).toBe(0);
    again.vacuum();
    again.close();
    expectNoMarkers("legacy SQLite", dumpDatabase(dbPath));
    expectNoMarkers("legacy SQLite file bytes", rawDbBytes(dbPath));
  });
});

function turnFixture(
  sessionId: string,
  turnIndex: number,
  body: string,
  currSnippet: string,
  prevSnippet: string,
  prevTurnIndex: number | null = null
): Omit<TurnRecord, "id"> {
  const diagnosis: CacheDiagnosis = {
    kind: prevTurnIndex === null ? "FIRST_TURN" : "VOLATILE_SYSTEM",
    byteOffset: 12,
    jsonPath: "$.system",
    prevSnippet,
    currSnippet,
    prevHighlightOffset: prevSnippet ? 5 : null,
    currHighlightOffset: currSnippet ? 5 : null,
    prevTurnIndex,
    summary: "System prompt changed at $.system (byte 12).",
    wastedUsd: 0,
    cacheHitRate: 0,
  };
  return {
    sessionId,
    turnIndex,
    timestampMs: 1_000 + turnIndex,
    provider: "anthropic",
    endpoint: "/v1/messages",
    model: "claude-sonnet-4-5",
    statusCode: 200,
    latencyMs: 5,
    healed: false,
    healChanges: [],
    usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 10 },
    costUsd: 0,
    diagnosis,
    rawRequestBody: JSON.stringify({ system: body }) + " ".repeat(300),
  };
}
