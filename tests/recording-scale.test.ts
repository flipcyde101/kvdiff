import { describe, it, expect, afterEach, vi } from "vitest";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { main } from "../src/cli.js";
import type { CacheBreakKind, ProviderKind, SessionSummary, TurnRecord } from "../src/types.js";

function startMockUpstream(handler: http.RequestListener): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("bad addr");
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Deep equality with a float tolerance (SQLite sums floats in its own order). */
function expectSummariesClose(a: SessionSummary, b: SessionSummary): void {
  const norm = (s: SessionSummary) =>
    JSON.parse(JSON.stringify(s, (_k, v: unknown) => (typeof v === "number" ? Math.round(v * 1e9) / 1e9 : v))) as unknown;
  expect(norm(a)).toEqual(norm(b));
}

let seq = 0;
function makeTurn(
  sessionId: string,
  turnIndex: number,
  kind: CacheBreakKind,
  opts: { provider?: ProviderKind; model?: string; read?: number; total?: number; wastedUsd?: number | null; wastedTokens?: number; usageAvailable?: boolean } = {}
): Omit<TurnRecord, "id"> {
  const total = opts.total ?? 4_000;
  const read = opts.read ?? 0;
  return {
    sessionId,
    turnIndex,
    timestampMs: 1_000 + turnIndex,
    provider: opts.provider ?? "anthropic",
    endpoint: "/v1/messages",
    model: opts.model ?? "claude-sonnet-4-5",
    statusCode: 200,
    latencyMs: 1,
    healed: false,
    healChanges: [],
    usage: {
      inputTokens: total - read,
      cacheReadTokens: read,
      cacheWriteTokens: 0,
      outputTokens: 7,
      totalPromptTokens: total,
      usageAvailable: opts.usageAvailable ?? true,
    },
    costUsd: null,
    diagnosis: {
      kind,
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "",
      wastedUsd: opts.wastedUsd === undefined ? 0.0123 : opts.wastedUsd,
      cacheHitRate: total > 0 ? read / total : 0,
      wastedTokens: opts.wastedTokens ?? 0,
      wastedMs: kind === "SLOT_EVICTED" ? 250 : null,
    },
    rawRequestBody: JSON.stringify({ model: "m", messages: [{ role: "user", content: `t${seq++}` }] }),
  };
}

describe("M17: live session summaries are incremental", () => {
  it("matches the full SQL aggregation after every kind of turn", () => {
    const store = new KvStore(":memory:");
    store.createSession({ id: "agg", label: "agg", healed: false });
    expectSummariesClose(store.getLiveSessionSummary("agg")!, store.getSessionSummary("agg")!);
    const turns = [
      makeTurn("agg", 1, "FIRST_TURN", { wastedUsd: 0 }),
      makeTurn("agg", 2, "NONE", { read: 3_900, wastedUsd: 0 }),
      makeTurn("agg", 3, "VOLATILE_SYSTEM", { read: 100, wastedTokens: 3_800, wastedUsd: 0.02 }),
      makeTurn("agg", 4, "USAGE_UNAVAILABLE", { usageAvailable: false, wastedUsd: null }),
      makeTurn("agg", 5, "HISTORY_MUTATED", { model: "unknown-cloud-model", wastedTokens: 900, wastedUsd: null }),
      makeTurn("agg", 6, "SLOT_EVICTED", { provider: "local-openai", model: "qwen", wastedTokens: 500, wastedUsd: 0 }),
      makeTurn("agg", 7, "FIRST_TURN", { model: "claude-haiku-4-5", total: 100_000, wastedUsd: 0 }),
      makeTurn("agg", 8, "NONE", { read: 9_000, total: 10_000, wastedUsd: 0 }),
    ];
    for (const t of turns) {
      store.recordTurn(t);
      expectSummariesClose(store.getLiveSessionSummary("agg")!, store.getSessionSummary("agg")!);
    }
    store.close();
  });

  it("picks up turns written by another connection to the same database", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-m17-"));
    try {
      const dbPath = join(dir, "kv.db");
      const a = new KvStore(dbPath);
      const b = new KvStore(dbPath);
      a.recordTurn(makeTurn("shared", 1, "FIRST_TURN"));
      expect(a.getLiveSessionSummary("shared")!.turnCount).toBe(1);
      b.recordTurn(makeTurn("shared", 2, "NONE", { read: 3_000 }));
      a.recordTurn(makeTurn("shared", 3, "NONE", { read: 3_000 }));
      expectSummariesClose(a.getLiveSessionSummary("shared")!, a.getSessionSummary("shared")!);
      expect(a.getLiveSessionSummary("shared")!.turnCount).toBe(3);
      a.close();
      b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the turn summaries used by the exit summary never decode request bodies", () => {
    const store = new KvStore(":memory:");
    for (let i = 1; i <= 3; i++) {
      const t = makeTurn("big", i, i === 1 ? "FIRST_TURN" : "NONE");
      store.recordTurn({ ...t, rawRequestBody: JSON.stringify({ model: "m", pad: "x".repeat(5_000), i }) });
    }
    // Corrupt every compressed body: decoding any of them would report decode_failed.
    (store as unknown as { db: DatabaseSync }).db.exec("UPDATE turns SET raw_request_body_gz = X'00010203'");
    const summaries = store.getSessionTurnSummaries("big");
    expect(summaries.map((t) => t.bodyStatus)).toEqual(["stored", "stored", "stored"]);
    expect(store.getSessionTurns("big").map((t) => t.bodyStatus)).toEqual(["decode_failed", "decode_failed", "decode_failed"]);
    store.close();
  });
});

describe("M17: recording does not aggregate the session per turn without UI clients", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function setup(session: string) {
    const upstream = await startMockUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "msg_1",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 100, cache_read_input_tokens: 3_000, cache_creation_input_tokens: 0, output_tokens: 1 },
          })
        );
      });
    });
    cleanups.push(() => new Promise<void>((r) => upstream.server.close(() => r())));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: session, upstreamAnthropic: upstream.url });
    cleanups.push(() => proxy.close());
    const post = (i: number) =>
      fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: `q${i}` }] }),
      }).then((r) => r.text());
    return { store, proxy, post };
  }

  it("skips session aggregation entirely when no UI client is connected", async () => {
    const { store, post } = await setup("s-quiet");
    const full = vi.spyOn(store, "getSessionSummary");
    const live = vi.spyOn(store, "getLiveSessionSummary");
    for (let i = 0; i < 5; i++) await post(i);
    await waitFor(() => (store.getSessionTurnSummaries("s-quiet").length === 5 ? true : undefined));
    expect(full).not.toHaveBeenCalled();
    expect(live).not.toHaveBeenCalled();
  });

  it("streams a correct, incrementally maintained summary to a connected client", async () => {
    const { store, proxy, post } = await setup("s-live");
    const events: Array<{ type: string; session?: SessionSummary }> = [];
    const controller = new AbortController();
    cleanups.push(() => controller.abort());
    const res = await fetch(`${proxy.url}/__kvdiff/api/events`, {
      headers: { authorization: `Bearer ${proxy.accessToken}` },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    let buf = "";
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          buf += Buffer.from(value).toString("utf8");
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            if (frame.startsWith("data: ")) events.push(JSON.parse(frame.slice(6)) as { type: string; session?: SessionSummary });
          }
        }
      } catch {
        // aborted on cleanup
      }
    })();
    await waitFor(() => (events.some((e) => e.type === "connected") ? true : undefined));

    const db = (store as unknown as { db: DatabaseSync }).db;
    const prepare = vi.spyOn(db, "prepare");
    for (let i = 0; i < 6; i++) await post(i);
    await waitFor(() => (events.filter((e) => e.type === "turn").length === 6 ? true : undefined));

    const aggregations = prepare.mock.calls.filter(([sql]) => String(sql).includes("LEFT JOIN turns t")).length;
    prepare.mockRestore();
    expect(aggregations).toBeLessThanOrEqual(1); // primed once, then folded per turn
    const last = events.filter((e) => e.type === "turn").pop()!;
    expectSummariesClose(last.session!, store.getSessionSummary("s-live")!);
    expect(last.session!.turnCount).toBe(6);
  });
});

describe("M17: the wrapper's exit summary reads turn summaries, not bodies", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("never loads full turns (and so never decompresses bodies) to render the exit summary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-m17-exit-"));
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
    const fullTurns = vi.spyOn(KvStore.prototype, "getSessionTurns");
    const summaries = vi.spyOn(KvStore.prototype, "getSessionTurnSummaries");
    let fullCalls = -1;
    let summaryCalls = -1;
    try {
      await main(["--db", join(dir, "kvdiff.db"), "--", process.execPath, "-e", "0"], { ...process.env, KVDIFF_HOME: dir });
      fullCalls = fullTurns.mock.calls.length;
      summaryCalls = summaries.mock.calls.length;
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
    expect(stderr.join("")).toContain("[kvdiff] Session complete");
    expect(fullCalls).toBe(0);
    expect(summaryCalls).toBe(1);
  });
});
