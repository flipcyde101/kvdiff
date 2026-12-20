import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import type { TurnRecord } from "../src/types.js";

// A live turn is priced once, by the store, at the moment its request reached kvdiff. A dated
// price change that lands while the request is in flight must not reach the recorded cost, and
// the cost and its uncertainty flags must come from the same estimate.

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

const closeServer = (server: http.Server) => new Promise<void>((resolve) => server.close(() => resolve()));

describe("live turns are priced at request start by one code path", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function recordAcross(model: string, startIso: string, endIso: string, usageMetadata: Record<string, number>) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(startIso));
    const upstream = await startMockUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        // The price change lands while the provider is generating.
        vi.setSystemTime(new Date(endIso));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ candidates: [{ finishReason: "STOP" }], usageMetadata }));
      });
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const seen: TurnRecord[] = [];
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "dated",
      upstreamGemini: upstream.url,
      onTurnRecorded: (t) => seen.push(t),
    });
    cleanups.push(() => proxy.close());

    const res = await fetch(`${proxy.url}/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "price me" }] }] }),
    });
    await res.text();
    await proxy.drainRecordings(5_000);
    const [stored] = store.getSessionTurnSummaries("dated");
    return { stored, live: seen[0] };
  }

  it("bills gemini-3.8-flash at the 2026 rate when the request starts before the 2027-01-01 change", async () => {
    const { stored, live } = await recordAcross("gemini-3.8-flash", "2026-12-31T23:59:59Z", "2027-01-01T00:00:05Z", {
      promptTokenCount: 100_000,
      candidatesTokenCount: 1_000,
    });
    // 100,000 input at $0.75/1M + 1,000 output at $3.75/1M (the 2027 card doubles both).
    const expected = (100_000 * 0.75 + 1_000 * 3.75) / 1e6;
    expect(stored.requestStartedMs).toBe(Date.parse("2026-12-31T23:59:59Z"));
    expect(stored.timestampMs).toBeGreaterThanOrEqual(Date.parse("2027-01-01T00:00:00Z"));
    expect(stored.costStatus).toBe("priced");
    expect(stored.costUsd).toBeCloseTo(expected, 12);
    // What the proxy hands to the live UI is the store's figure, not a second estimate.
    expect(live.costUsd).toBe(stored.costUsd);
  });

  it("keeps a Gemini 4 turn started before the 2027-01-12 write premium free of the premium flag", async () => {
    const { stored, live } = await recordAcross("gemini-4-neon", "2027-01-11T23:59:58Z", "2027-01-12T00:00:03Z", {
      promptTokenCount: 40_000,
      candidatesTokenCount: 200,
    });
    expect(stored.costStatus).toBe("priced");
    expect(stored.costUsd).toBeCloseTo((40_000 * 3 + 200 * 15) / 1e6, 12);
    expect(stored.costUncertainReasons).toBeUndefined();
    expect(live.costUncertainReasons).toBeUndefined();
    expect(live.costUsd).toBe(stored.costUsd);
  });

  it("flags the unreported write premium on a Gemini 4 turn that starts after 2027-01-12", async () => {
    const { stored, live } = await recordAcross("gemini-4-neon", "2027-01-12T00:00:01Z", "2027-01-12T00:00:04Z", {
      promptTokenCount: 40_000,
      candidatesTokenCount: 200,
    });
    expect(stored.costUncertainReasons).toEqual(["CACHE_WRITE_UNREPORTED"]);
    expect(live.costUncertainReasons).toEqual(["CACHE_WRITE_UNREPORTED"]);
    expect(live.costUsd).toBe(stored.costUsd);
  });
});
