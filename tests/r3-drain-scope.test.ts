import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import { closeServer, deferred, readBody, startMockUpstream, withTimeout } from "./helpers/http.js";
import { anthropicStream as sse, clientProgram, wrappedRun } from "./helpers/wrapped-run.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("A06: a generation request is pending while its upstream is being verified", () => {
  it("a drain during the verification lookup does not report drained", async () => {
    const lookupStarted = deferred();
    const release = deferred<string[] | null>();
    let calls = 0;
    const lookup = vi.fn(async () => {
      calls++;
      if (calls === 1) return null; // startup: unresolved, so checked before first use
      lookupStarted.resolve();
      return release.promise;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const probePort = await new Promise<number>((r) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => r(p));
      });
    });
    const proxy = await createProxyServer({
      store,
      port: probePort,
      heal: false,
      defaultSessionId: "s-a06",
      upstreamOpenAi: `http://gw.internal:${probePort}`,
      selfTargetProbe: { lookup },
    });
    cleanups.push(() => proxy.close({ drainTimeoutMs: 100 }));
    const resp = fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}',
    }).then((r) => r.status);
    await withTimeout(lookupStarted.promise, 3000, "the verification lookup");
    const during = await proxy.drainRecordings(50);
    expect(during).toMatchObject({ drained: false, pending: 1 });
    // The check then refuses (the name points back here): the pending entry is settled.
    release.resolve(["127.0.0.1"]);
    expect(await resp).toBe(508);
    expect(await proxy.drainRecordings(1000)).toMatchObject({ drained: true, pending: 0 });
  });
});

describe("A07: recording outcomes are scoped to the session being judged", () => {
  it("drainRecordings({ sessionId }) reports only that session's failures and pending work", async () => {
    const upstream = await startMockUpstream(async (req, res) => {
      const body = (await readBody(req)).toString("utf8");
      res.writeHead(200, { "content-type": body.includes("broken") ? "application/json" : "text/event-stream" });
      res.end(body.includes("broken") ? "<html>gateway hiccup</html>" : sse(0, 10_000));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s-A", upstreamAnthropic: upstream.url });
    cleanups.push(() => proxy.close());
    const send = (session: string, content: string) =>
      fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-kvdiff-session": session },
        body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, messages: [{ role: "user", content }] }),
      }).then((r) => r.text());
    await send("s-A", "fine");
    await send("s-B", "broken");
    expect(await proxy.drainRecordings(3000, { sessionId: "s-A" })).toEqual({ drained: true, pending: 0, failed: 0, unreadable: 0 });
    expect(await proxy.drainRecordings(3000, { sessionId: "s-B" })).toEqual({ drained: true, pending: 0, failed: 0, unreadable: 1 });
    expect(await proxy.drainRecordings(3000)).toEqual({ drained: true, pending: 0, failed: 0, unreadable: 1 });
  });

  it("a wrapped run is not failed by an unreadable response in another session on the same listener", async () => {
    let call = 0;
    const upstream = await startMockUpstream(async (req, res) => {
      const body = (await readBody(req)).toString("utf8");
      call++;
      const broken = body.includes("other-session");
      res.writeHead(200, { "content-type": broken ? "application/json" : "text/event-stream" });
      res.end(broken ? "<html>gateway hiccup</html>" : sse(call === 1 ? 0 : 9_900, call === 1 ? 10_000 : 100));
    });
    cleanups.push(() => closeServer(upstream.server));
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-a07-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const program = clientProgram(`
      const u = { role: "user", content: "hello" };
      await send([u]);
      await send([u, { role: "assistant", content: "ok" }, { role: "user", content: "more" }]);
      await send([{ role: "user", content: "other-session" }], { "x-kvdiff-session": "someone-else" });
    `);
    const { code, stderr } = await wrappedRun(cleanups, dir, upstream.url, ["--fail-on-break", "--min-hit-rate", "80"], program);
    expect(call).toBe(3);
    expect(code, stderr).toBe(0);
    expect(stderr).not.toMatch(/could not be read/);
  }, 40_000);
});
