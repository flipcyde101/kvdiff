import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { formatExitSummary } from "../src/launcher/hud.js";
import type { TurnRecord } from "../src/types.js";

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

async function waitForTurns(store: KvStore, sessionId: string, n: number): Promise<TurnRecord[]> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const turns = store.getSessionTurns(sessionId);
    if (turns.length >= n) return turns;
    if (Date.now() > deadline) throw new Error(`expected ${n} turns, have ${turns.length}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const usageMiss = {
  inputTokens: 5_000,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 10,
  totalPromptTokens: 5_000,
  usageAvailable: true,
};

function prevTurn(overrides: Partial<TurnRecord>): TurnRecord {
  return {
    id: 1,
    sessionId: "s",
    turnIndex: 1,
    timestampMs: 1_000,
    provider: "anthropic",
    endpoint: "/v1/messages",
    model: "claude-sonnet-4-5",
    statusCode: 200,
    latencyMs: 1,
    healed: false,
    healChanges: [],
    usage: { ...usageMiss },
    costUsd: 0,
    diagnosis: {
      kind: "FIRST_TURN",
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "",
      wastedUsd: 0,
      cacheHitRate: 0,
    },
    rawRequestBody: "",
    ...overrides,
  };
}

describe("M7: an unavailable baseline body is never byte-diffed", () => {
  const currBody = Buffer.from(
    JSON.stringify({ model: "claude-sonnet-4-5", system: "s", messages: [{ role: "user", content: "hello world" }] })
  );

  it.each([
    ["pruned", "pruned"],
    ["not_stored", "not_stored"],
    [undefined, "missing"],
  ] as const)("diagnoses from token counts only (body status %s -> %s)", (bodyStatus, reason) => {
    const d = diagnoseCacheBreak({
      provider: "anthropic",
      prevTurn: prevTurn(bodyStatus ? { bodyStatus } : {}),
      currBody,
      currModel: "claude-sonnet-4-5",
      currTimestampMs: 2_000,
      currUsage: usageMiss,
    });
    expect(d.byteOffset).toBeNull();
    expect(d.jsonPath).toBeNull();
    expect(d.prevSnippet).toBe("");
    expect(d.currSnippet).toBe("");
    expect(d.locationUnavailable).toBe(reason);
    expect(d.kind).toBe("UNKNOWN");
    expect(d.summary).toMatch(/location unavailable/i);
    expect(d.summary).not.toMatch(/byte \d/);
    expect(d.wastedTokens).toBe(5_000);
    expect(d.prevTurnIndex).toBe(1);
  });

  it("an explicit reason from the caller wins (e.g. evicted from the in-memory cache)", () => {
    const d = diagnoseCacheBreak({
      provider: "anthropic",
      prevTurn: prevTurn({ bodyStatus: "not_stored" }),
      prevBodyUnavailable: "evicted",
      currBody,
      currModel: "claude-sonnet-4-5",
      currTimestampMs: 2_000,
      currUsage: usageMiss,
    });
    expect(d.locationUnavailable).toBe("evicted");
  });

  it("still names a model switch, which needs no bytes", () => {
    const d = diagnoseCacheBreak({
      provider: "anthropic",
      prevTurn: prevTurn({ model: "claude-opus-4-5", bodyStatus: "pruned" }),
      currBody,
      currModel: "claude-sonnet-4-5",
      currTimestampMs: 2_000,
      currUsage: usageMiss,
    });
    expect(d.kind).toBe("MODEL_CHANGED");
    expect(d.byteOffset).toBeNull();
    expect(d.locationUnavailable).toBe("pruned");
  });

  it("the exit summary says the location is unavailable instead of byte 0", () => {
    const d = diagnoseCacheBreak({
      provider: "anthropic",
      prevTurn: prevTurn({ bodyStatus: "pruned" }),
      currBody,
      currModel: "claude-sonnet-4-5",
      currTimestampMs: 2_000,
      currUsage: usageMiss,
    });
    const text = formatExitSummary([prevTurn({ turnIndex: 2, diagnosis: d })], "ui");
    expect(text).toMatch(/location unavailable \(pruned\)/);
    expect(text).not.toMatch(/byte 0/);
  });
});

describe("M7: proxy reports why the baseline body is unavailable", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function setup(store: KvStore, session: string, noStoreBody: boolean) {
    const upstream = await startMockUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "msg_x",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 5_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 },
          })
        );
      });
    });
    cleanups.push(() => new Promise<void>((r) => upstream.server.close(() => r())));
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      noStoreBody,
      defaultSessionId: session,
      upstreamAnthropic: upstream.url,
    });
    const post = (first: string, extra: string[] = []) => {
      const messages: Array<{ role: string; content: string }> = [{ role: "user", content: first + " ".repeat(300) }];
      for (const m of extra) messages.push({ role: "assistant", content: "ok" }, { role: "user", content: m });
      return fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "claude-sonnet-4-5", system: "sys", messages }),
      }).then((r) => r.text());
    };
    return { proxy, post };
  }

  function lastDiagnosis(store: KvStore, session: string) {
    const turns = store.getSessionTurnSummaries(session);
    return turns[turns.length - 1].diagnosis;
  }

  it("privacy mode: evicted from the 32-body in-memory cache", async () => {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const { proxy, post } = await setup(store, "s-evict", true);
    cleanups.push(() => proxy.close());
    await post("A");
    for (let i = 0; i < 33; i++) await post(`helper-${i}`);
    await waitForTurns(store, "s-evict", 34);
    await post("A", ["next"]);
    await waitForTurns(store, "s-evict", 35);
    const d = lastDiagnosis(store, "s-evict");
    expect(d.prevTurnIndex).toBe(1);
    expect(d.locationUnavailable).toBe("evicted");
    expect(d.byteOffset).toBeNull();
  });

  it("privacy mode: baseline recorded before this kvdiff process started", async () => {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const first = await setup(store, "s-restart", true);
    await first.post("A");
    await waitForTurns(store, "s-restart", 1);
    await first.proxy.close();
    const second = await setup(store, "s-restart", true);
    cleanups.push(() => second.proxy.close());
    await second.post("A", ["next"]);
    await waitForTurns(store, "s-restart", 2);
    expect(lastDiagnosis(store, "s-restart").locationUnavailable).toBe("restarted");
  });

  it("pruned baseline body", async () => {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const { proxy, post } = await setup(store, "s-pruned", false);
    cleanups.push(() => proxy.close());
    await post("A");
    await waitForTurns(store, "s-pruned", 1);
    store.pruneBodies({ keepPerSession: 0 });
    await post("A", ["next"]);
    await waitForTurns(store, "s-pruned", 2);
    const d = lastDiagnosis(store, "s-pruned");
    expect(d.locationUnavailable).toBe("pruned");
    expect(d.jsonPath).toBeNull();
  });

  it("stored body that fails gzip hydration", async () => {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const { proxy, post } = await setup(store, "s-gz", false);
    cleanups.push(() => proxy.close());
    await post("A");
    await waitForTurns(store, "s-gz", 1);
    (store as unknown as { db: DatabaseSync }).db
      .prepare("UPDATE turns SET raw_request_body_gz = ? WHERE session_id = 's-gz'")
      .run(Buffer.from("not gzip at all"));
    await post("A", ["next"]);
    await waitForTurns(store, "s-gz", 2);
    const d = lastDiagnosis(store, "s-gz");
    expect(d.locationUnavailable).toBe("decode_failed");
    expect(d.byteOffset).toBeNull();
  });

  it("a stored, readable baseline still gets a byte location", async () => {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const { proxy, post } = await setup(store, "s-ok", false);
    cleanups.push(() => proxy.close());
    await post("A");
    await waitForTurns(store, "s-ok", 1);
    await post("A", ["next"]);
    await waitForTurns(store, "s-ok", 2);
    const d = lastDiagnosis(store, "s-ok");
    expect(d.locationUnavailable).toBeUndefined();
    expect(d.byteOffset).not.toBeNull();
  });
});
