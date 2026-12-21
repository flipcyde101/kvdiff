import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { main } from "../src/cli.js";
import { closeServer, deferred, readBody, startMockUpstream, withTimeout } from "./helpers/http.js";

const frame = (obj: unknown) => `event: ${(obj as { type: string }).type}\ndata: ${JSON.stringify(obj)}\n\n`;
const sse = (cacheRead: number, input: number) =>
  [
    frame({ type: "message_start", message: { usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0, output_tokens: 1 } } }),
    frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }),
    frame({ type: "message_stop" }),
  ].join("");

const ticks = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

// M9: the client can see the end of a streamed response before kvdiff has finished accounting
// for it. Pending recordings are tracked and drained (bounded) before summaries, gates and close.
describe("M9: pending turn recordings are drained before results are read", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it("drainRecordings waits for an in-flight compressed stream to be recorded", async () => {
    const received = deferred();
    const release = deferred();
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
      const gz = gzipSync(Buffer.from(sse(900, 100)));
      res.write(gz.subarray(0, 10));
      received.resolve();
      await release.promise;
      res.end(gz.subarray(10));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s-drain", upstreamAnthropic: upstream.url });
    cleanups.push(() => proxy.close());

    const resp = fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    await withTimeout(received.promise, 3000, "the upstream to start streaming");

    let settled = false;
    const drained = proxy.drainRecordings(5000).then((r) => {
      settled = true;
      return r;
    });
    await ticks(20);
    expect(settled).toBe(false);
    expect(store.getSessionTurns("s-drain")).toHaveLength(0);

    release.resolve();
    expect(await drained).toEqual({ drained: true, pending: 0, failed: 0, unreadable: 0 });
    // No wait needed: once drained, the turn is already in SQLite.
    expect(store.getSessionTurns("s-drain")).toHaveLength(1);
    await (await resp).arrayBuffer();
  });

  it("gives up after the bounded timeout and reports what is still pending", async () => {
    const received = deferred();
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(frame({ type: "message_start", message: { usage: { input_tokens: 1 } } }));
      received.resolve();
      // never ends on its own
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s-hang", upstreamAnthropic: upstream.url });
    cleanups.push(() => proxy.close());

    const abort = new AbortController();
    const resp = fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, messages: [] }),
      signal: abort.signal,
    }).catch(() => null);
    await withTimeout(received.promise, 3000, "the upstream to start streaming");

    const started = Date.now();
    expect(await proxy.drainRecordings(100)).toEqual({ drained: false, pending: 1, failed: 0, unreadable: 0 });
    expect(Date.now() - started).toBeLessThan(2000);

    // The client giving up settles the pending recording without a turn.
    abort.abort();
    await resp;
    expect(await proxy.drainRecordings(3000)).toEqual({ drained: true, pending: 0, failed: 0, unreadable: 0 });
    expect(store.getSessionTurns("s-hang")).toHaveLength(0);
  });

  it("a wrapped child that exits right after its last streamed response still has that turn gated", async () => {
    // Turn 2's compressed stream carries a large padding comment, so kvdiff is still decoding it
    // when the child has already read the response and exited.
    const padding = `: ${" ".repeat(6 * 1024 * 1024)}\n\n`;
    let call = 0;
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      call++;
      const text = call === 1 ? sse(0, 10_000) : padding + sse(9_900, 100);
      res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
      res.end(gzipSync(Buffer.from(text)));
    });
    cleanups.push(() => closeServer(upstream.server));

    const dir = mkdtempSync(join(tmpdir(), "kvdiff-drain-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const child = `
      const http = require("node:http");
      const base = new URL(process.env.ANTHROPIC_BASE_URL);
      const send = (messages) => new Promise((resolve, reject) => {
        const req = http.request({ host: base.hostname, port: base.port, method: "POST", path: "/v1/messages",
          headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" } }, (res) => {
          res.on("data", () => {});
          res.on("end", resolve);
        });
        req.on("error", reject);
        req.end(JSON.stringify({ model: "claude-sonnet-4-5", stream: true, system: "sys", messages }));
      });
      (async () => {
        await send([{ role: "user", content: "hello" }]);
        await send([{ role: "user", content: "hello" }, { role: "assistant", content: "ok" }, { role: "user", content: "more" }]);
        process.exit(0);
      })().catch(() => process.exit(1));
    `;

    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const prevExit = process.exitCode;
    cleanups.push(() => {
      process.exitCode = prevExit;
    });

    await withTimeout(
      main(
        ["--db", join(dir, "kv.db"), "--upstream-anthropic", upstream.url, "--min-hit-rate", "80", "--", process.execPath, "-e", child],
        { ...process.env, KVDIFF_HOME: dir, ANTHROPIC_BASE_URL: "" }
      ),
      30_000,
      "the wrapped run"
    );
    const code = process.exitCode;
    process.exitCode = prevExit;
    expect(code, stderr.join("")).toBe(0);
    expect(stderr.join("")).not.toContain("insufficient data");

    const store = new KvStore(join(dir, "kv.db"));
    cleanups.push(() => store.close());
    const [session] = store.listSessions();
    expect(session.turnCount).toBe(2);
  }, 40_000);
  it("N3: a failed SQLite insert and an unreadable 2xx body are counted, not reported as drained successes", async () => {
    let call = 0;
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      call++;
      res.writeHead(200, { "content-type": call === 3 ? "application/json" : "text/event-stream" });
      res.end(call === 3 ? '{"id":"msg_cut","usage":{"input_tok' : sse(call === 1 ? 0 : 9_000, call === 1 ? 9_000 : 100));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s-fail", upstreamAnthropic: upstream.url });
    cleanups.push(() => proxy.close());
    const warn: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      warn.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const realRecord = store.recordTurnAtomic.bind(store);
    let inserts = 0;
    vi.spyOn(store, "recordTurnAtomic").mockImplementation((...a: Parameters<KvStore["recordTurnAtomic"]>) => {
      inserts++;
      if (inserts === 2) throw new Error("SQLITE_FULL: database or disk is full");
      return realRecord(...a);
    });
    const send = async () => {
      const r = await fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      await r.arrayBuffer();
    };
    await send();
    await send(); // recording fails
    await send(); // 200 with a cut-off JSON body
    expect(await proxy.drainRecordings(3000)).toEqual({ drained: true, pending: 0, failed: 1, unreadable: 1 });
    expect(store.getSessionTurns("s-fail")).toHaveLength(1);
    expect(warn.join("")).toContain("failed to record turn: SQLITE_FULL");
  });

  it("N3: wrap mode turns an otherwise passing gate into insufficient data when a response could not be read", async () => {
    let call = 0;
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      call++;
      res.writeHead(200, { "content-type": call === 3 ? "application/json" : "text/event-stream" });
      res.end(call === 3 ? "<html>gateway hiccup</html>" : sse(call === 1 ? 0 : 9_900, call === 1 ? 10_000 : 100));
    });
    cleanups.push(() => closeServer(upstream.server));
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-n3-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const child = `
      const http = require("node:http");
      const base = new URL(process.env.ANTHROPIC_BASE_URL);
      const send = (messages) => new Promise((resolve, reject) => {
        const req = http.request({ host: base.hostname, port: base.port, method: "POST", path: "/v1/messages",
          headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" } }, (res) => {
          res.on("data", () => {});
          res.on("end", resolve);
        });
        req.on("error", reject);
        req.end(JSON.stringify({ model: "claude-sonnet-4-5", stream: true, system: "sys", messages }));
      });
      (async () => {
        const u = { role: "user", content: "hello" };
        await send([u]);
        await send([u, { role: "assistant", content: "ok" }, { role: "user", content: "more" }]);
        await send([u, { role: "assistant", content: "ok" }, { role: "user", content: "more" }, { role: "assistant", content: "ok" }, { role: "user", content: "again" }]);
        process.exit(0);
      })().catch(() => process.exit(1));
    `;
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const prevExit = process.exitCode;
    cleanups.push(() => {
      process.exitCode = prevExit;
    });
    await withTimeout(
      main(
        ["--db", join(dir, "kv.db"), "--upstream-anthropic", upstream.url, "--fail-on-break", "--min-hit-rate", "80", "--", process.execPath, "-e", child],
        { ...process.env, KVDIFF_HOME: dir, ANTHROPIC_BASE_URL: "" }
      ),
      30_000,
      "the wrapped run"
    );
    const code = process.exitCode;
    process.exitCode = prevExit;
    expect(code, stderr.join("")).toBe(3);
    expect(stderr.join("")).toMatch(/insufficient data: .*1 successful response\(s\) could not be read/);
  }, 40_000);
});
