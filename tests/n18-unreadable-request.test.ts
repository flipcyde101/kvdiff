import { afterEach, describe, expect, it, vi } from "vitest";
import { gzipSync } from "node:zlib";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import { evaluateCiGates } from "../src/cli.js";
import { closeServer, readBody, startMockUpstream } from "./helpers/http.js";

/**
 * N18: a generation that succeeded but whose request kvdiff could not read (a content encoding it
 * does not decode, or one that expands past the buffer limit) is not recorded as a turn. It must
 * then count as unreadable, or a CI gate judges the session as if that generation never happened.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

const OK_RESPONSE = JSON.stringify({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-5",
  content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 },
});

async function setup(status = 200, maxRequestBytes?: number) {
  const seen: Array<{ encoding: string | undefined; body: Buffer }> = [];
  const upstream = await startMockUpstream(async (req, res) => {
    seen.push({ encoding: req.headers["content-encoding"] as string | undefined, body: await readBody(req) });
    res.writeHead(status, { "content-type": "application/json" });
    res.end(status === 200 ? OK_RESPONSE : JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "no" } }));
  });
  cleanups.push(() => closeServer(upstream.server));
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
  const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s", upstreamAnthropic: upstream.url, maxRequestBytes });
  cleanups.push(() => proxy.close({ drainTimeoutMs: 100 }));
  const post = (body: Buffer | string, encoding?: string) =>
    fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...(encoding ? { "content-encoding": encoding } : {}) },
      body: typeof body === "string" ? body : new Uint8Array(body),
    }).then(async (r) => ({ status: r.status, text: await r.text() }));
  return { proxy, store, seen, post };
}

const REQUEST = JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 5, messages: [{ role: "user", content: "hi" }] });

describe("N18: a successful generation kvdiff could not read counts as unreadable", () => {
  it("a request in an encoding kvdiff does not decode is forwarded as sent and counted", async () => {
    const { proxy, store, seen, post } = await setup();
    const opaque = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02, 0x03]); // not decoded by kvdiff
    const res = await post(opaque, "zstd-test");
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].encoding).toBe("zstd-test");
    expect(seen[0].body.equals(opaque)).toBe(true);
    expect(await proxy.drainRecordings(3000)).toEqual({ drained: true, pending: 0, failed: 0, unreadable: 1 });
    expect(await proxy.drainRecordings(3000, { sessionId: "s" })).toEqual({ drained: true, pending: 0, failed: 0, unreadable: 1 });
    expect(store.getSessionTurnSummaries("s")).toEqual([]);
  });

  it("a gzip request that expands past the buffer limit is counted too", async () => {
    const { proxy, post } = await setup(200, 4096);
    const big = gzipSync(Buffer.from(JSON.stringify({ model: "m", messages: [{ role: "user", content: "x".repeat(64 * 1024) }] })));
    expect(big.length).toBeLessThan(4096);
    expect((await post(big, "gzip")).status).toBe(200);
    expect(await proxy.drainRecordings(3000)).toMatchObject({ drained: true, unreadable: 1 });
  });

  it("the gates then report insufficient data instead of passing", async () => {
    const { proxy, store, post } = await setup();
    await post(REQUEST); // one readable turn (a warm-up)
    await post(Buffer.from([1, 2, 3, 4]), "zstd-test");
    const drain = await proxy.drainRecordings(3000, { sessionId: "s" });
    expect(drain).toMatchObject({ drained: true, unreadable: 1 });
    expect(store.getSessionTurnSummaries("s")).toHaveLength(1);
    const gate = evaluateCiGates(store.getSessionSummary("s"), { failOnBreak: true }, drain);
    expect(gate.status).toBe("insufficient_data");
    expect(gate.reasons.join("; ")).toMatch(/1 successful response\(s\) could not be read/);
  });

  it("a readable request and a refused unreadable one are not counted", async () => {
    const ok = await setup();
    await ok.post(REQUEST);
    await ok.post(gzipSync(Buffer.from(REQUEST)), "gzip");
    expect(await ok.proxy.drainRecordings(3000)).toEqual({ drained: true, pending: 0, failed: 0, unreadable: 0 });
    expect(ok.store.getSessionTurnSummaries("s")).toHaveLength(2);

    const refused = await setup(400);
    expect((await refused.post(Buffer.from([1, 2, 3, 4]), "zstd-test")).status).toBe(400);
    expect(await refused.proxy.drainRecordings(3000)).toEqual({ drained: true, pending: 0, failed: 0, unreadable: 0 });
  });
});
