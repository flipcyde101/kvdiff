import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, createServer, type AddressInfo } from "node:net";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import { deferred, withTimeout } from "./helpers/http.js";

/*
 * Neon R02: an upstream whose name did not resolve at startup is checked before its first use,
 * which is an await. A client that went away during that check left a request whose body would
 * never end: reading it waited forever, the pending recording was never settled, wrap mode's
 * drain timed out (exit 3) and shutdown waited for it. A request that is gone by the time the
 * check returns is now dropped, and a body read on a closed request fails instead of hanging.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function freePort(): Promise<number> {
  return new Promise<number>((r) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => r(p));
    });
  });
}

async function setup() {
  const lookupStarted = deferred();
  const release = deferred<string[] | null>();
  let calls = 0;
  const lookup = vi.fn(async () => {
    calls++;
    if (calls === 1) return null; // startup: unresolved, so the name is checked before first use
    lookupStarted.resolve();
    return release.promise;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  const port = await freePort();
  const proxy = await createProxyServer({
    store,
    port,
    heal: false,
    defaultSessionId: "s-r02",
    upstreamOpenAi: `http://gw.internal:${port}`,
    selfTargetProbe: { lookup },
  });
  cleanups.push(() => proxy.close({ drainTimeoutMs: 100 }));
  return { proxy, port, lookupStarted, release, lookup };
}

/** Sends the head and part of a body, then waits; the returned function drops the connection. */
function partialRequest(port: number, path: string) {
  const sock = connect(port, "127.0.0.1");
  const closed = new Promise<void>((r) => sock.on("close", () => r()));
  sock.on("error", () => {});
  sock.write(
    `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"model":"gpt-5",`
  );
  return {
    abort: async () => {
      sock.destroy();
      await closed;
    },
  };
}

describe("R02: a client that leaves during the upstream check", () => {
  it("a generation request settles its pending recording instead of waiting for a body that never ends", async () => {
    const { proxy, port, lookupStarted, release } = await setup();
    const client = partialRequest(port, "/v1/chat/completions");
    await withTimeout(lookupStarted.promise, 3000, "the verification lookup");
    expect(await proxy.drainRecordings(50)).toMatchObject({ drained: false, pending: 1 });
    await client.abort();
    // Let the server see the connection close before the check returns.
    await new Promise((r) => setTimeout(r, 100));
    release.resolve(["203.0.113.7"]); // the name is safe: no loop back to this listener
    expect(await proxy.drainRecordings(2000)).toMatchObject({ drained: true, pending: 0 });
  });

  it("a request on another route is not forwarded once its client is gone", async () => {
    const { proxy, port, lookupStarted, release, lookup } = await setup();
    const client = partialRequest(port, "/v1/files");
    await withTimeout(lookupStarted.promise, 3000, "the verification lookup");
    await client.abort();
    await new Promise((r) => setTimeout(r, 100));
    release.resolve(["203.0.113.7"]);
    await new Promise((r) => setTimeout(r, 200));
    // Startup and the check looked the name up; no connection was opened for the dead request
    // (connecting would look it up a third time, and the upstream request would stay open).
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});
