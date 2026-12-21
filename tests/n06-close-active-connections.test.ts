import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { main } from "../src/cli.js";
import { closeServer, deferred, startMockUpstream, waitFor, withTimeout } from "./helpers/http.js";

/**
 * N06: closing the proxy must end. http.Server.close() only stops accepting and then waits for
 * every connection to finish, and a request in flight (an abandoned stream, an upstream that never
 * answers, a browser tab's event stream) does not finish by itself, so kvdiff hung at exit.
 */

const stops: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (stops.length) await stops.pop()!();
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

/** An upstream that sends the response head and one event, then never finishes. */
async function hangingUpstream() {
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("event: ping\ndata: {}\n\n");
  });
  stops.push(() => closeServer(upstream.server));
  return upstream;
}

/** Start a request and resolve `started` at its first byte, `closed` when its connection ends. */
function openRequest(url: string, init: { method: string; headers?: Record<string, string>; body?: string }) {
  const started = deferred();
  const closed = deferred();
  const req = http.request(url, { method: init.method, headers: init.headers, agent: false }, (res) => {
    res.once("data", () => started.resolve());
    res.on("close", () => closed.resolve());
    res.on("error", () => closed.resolve());
  });
  req.on("error", () => closed.resolve());
  req.end(init.body);
  stops.push(() => void req.destroy());
  return { started: started.promise, closed: closed.promise };
}

describe("N06: closing the proxy ends even with connections in use", () => {
  it("close() returns while a streamed generation is still in flight, and cuts it", async () => {
    const upstream = await hangingUpstream();
    const store = new KvStore(":memory:");
    stops.push(() => store.close());
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s", upstreamAnthropic: upstream.url });
    stops.push(() => proxy.close({ drainTimeoutMs: 0 }));

    const call = openRequest(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 5, stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    await withTimeout(call.started, 5_000, "the first streamed byte");

    await withTimeout(proxy.close({ drainTimeoutMs: 0 }), 5_000, "close() with a request in flight");
    await withTimeout(call.closed, 5_000, "the in-flight connection to be cut");
    expect(proxy.server.listening).toBe(false);
  });

  it("close() returns while a UI event stream is open on a kept-alive connection", async () => {
    const store = new KvStore(":memory:");
    stops.push(() => store.close());
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s" });
    stops.push(() => proxy.close({ drainTimeoutMs: 0 }));
    const agent = new http.Agent({ keepAlive: true });
    stops.push(() => agent.destroy());
    const started = deferred();
    const req = http.request(
      `${proxy.url}/__kvdiff/api/events`,
      { agent, headers: { authorization: `Bearer ${proxy.accessToken}` } },
      (res) => {
        res.once("data", () => started.resolve());
        res.resume();
      }
    );
    req.on("error", () => {});
    req.end();
    await withTimeout(started.promise, 5_000, "the event stream to open");

    const before = Date.now();
    await withTimeout(proxy.close({ drainTimeoutMs: 0 }), 4_000, "close() with an event stream open");
    // Well under the 5 s keep-alive timeout an idle kept-alive socket would otherwise sit out.
    expect(Date.now() - before).toBeLessThan(2_000);
  });

  it("wrap mode exits when another client still has a request in flight", async () => {
    const upstream = await hangingUpstream();
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-n06-"));
    stops.push(() => rmSync(dir, { recursive: true, force: true }));
    const go = join(dir, "go");
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
    // The wrapped command waits until the test's own request is in flight, then exits 0.
    const child = "const fs=require('fs');const t=setInterval(()=>{if(fs.existsSync(process.argv[1])){clearInterval(t);}},20);";
    const run = main(
      ["--db", join(dir, "k.db"), "--upstream-anthropic", upstream.url, "--", process.execPath, "-e", child, go],
      { ...process.env, KVDIFF_HOME: dir },
      { isInteractive: () => false }
    );
    const proxyUrl = await waitFor(() => /via (http:\/\/127\.0\.0\.1:\d+)/.exec(stderr.join(""))?.[1], 10_000, "the wrap banner");
    // Not a generation route: it is proxied, never recorded, so no recording drain waits for it.
    const call = openRequest(`${proxyUrl}/v1/models`, { method: "GET", headers: { "anthropic-version": "2023-06-01" } });
    await withTimeout(call.started, 5_000, "the other client's request to be in flight");
    writeFileSync(go, "");

    await withTimeout(run, 10_000, "wrap mode to exit with another client's request in flight");
    expect(process.exitCode).toBe(0);
    await withTimeout(call.closed, 5_000, "the other client's connection to be cut");
    expect(readdirSync(dir).filter((f) => f.startsWith("ui-token"))).toEqual([]);
    expect(existsSync(join(dir, "k.db"))).toBe(true);
  });
});
