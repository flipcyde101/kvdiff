import { afterEach, describe, expect, it, vi } from "vitest";
import { connect } from "node:net";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import { closeServer, deferred, readBody, startMockUpstream, waitFor } from "./helpers/http.js";

/*
 * Neon round 3 S06, part 1: under --heal-timestamps a Responses continuation waits (up to a
 * second) for its parent's recording before it is forwarded. A client that left during that wait
 * still had its request sent upstream (spending tokens on a reply nobody reads), and the close
 * listener that cancels the upstream request was attached only after the client had already
 * closed, so it never fired. A request whose client is gone by then is now dropped and its
 * pending recording settled.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

const RESPONSE = (id: string) => ({
  id,
  object: "response",
  status: "completed",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
  usage: { input_tokens: 10, output_tokens: 1 },
});

async function setup() {
  const seen: string[] = [];
  const releaseParent = deferred();
  const upstream = await startMockUpstream(async (req, res) => {
    const body = JSON.parse((await readBody(req)).toString("utf8")) as { input: string };
    seen.push(body.input);
    if (body.input === "parent") await releaseParent.promise;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(RESPONSE(body.input === "parent" ? "resp_parent" : "resp_child")));
  });
  cleanups.push(() => closeServer(upstream.server));
  vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  const proxy = await createProxyServer({
    store,
    port: 0,
    heal: false,
    healTimestamps: true,
    defaultSessionId: "s-s06",
    upstreamOpenAi: upstream.url,
  });
  cleanups.push(() => proxy.close({ drainTimeoutMs: 100 }));
  const port = Number(new URL(proxy.url).port);
  return { proxy, port, seen, releaseParent };
}

/** Sends a whole request on a raw socket; the returned function drops the connection. */
function rawPost(port: number, body: unknown) {
  const json = JSON.stringify(body);
  const sock = connect(port, "127.0.0.1");
  const closed = new Promise<void>((r) => sock.on("close", () => r()));
  sock.on("error", () => {});
  sock.write(
    `POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`
  );
  return {
    abort: async () => {
      sock.destroy();
      await closed;
    },
  };
}

describe("S06: a client that leaves while its continuation waits for the parent", () => {
  it("is not forwarded upstream, and its recording settles", async () => {
    const { proxy, port, seen, releaseParent } = await setup();
    const parent = fetch(`${proxy.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5", input: "parent" }),
    }).then((r) => r.text());
    await waitFor(() => seen.includes("parent"), 3000, "the parent reaching upstream");

    const child = rawPost(port, { model: "gpt-5", previous_response_id: "resp_parent", input: "child" });
    await new Promise((r) => setTimeout(r, 150)); // the child is now waiting for its parent
    await child.abort();
    // Past the parent wait: the child would have been forwarded by now.
    await new Promise((r) => setTimeout(r, 1300));
    expect(seen).toEqual(["parent"]);

    releaseParent.resolve();
    await parent;
    expect(await proxy.drainRecordings(2000)).toMatchObject({ drained: true, pending: 0 });
  });

  it("control: a continuation whose client stays is forwarded after the wait", async () => {
    const { proxy, seen, releaseParent } = await setup();
    const parent = fetch(`${proxy.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5", input: "parent" }),
    }).then((r) => r.text());
    await waitFor(() => seen.includes("parent"), 3000, "the parent reaching upstream");
    const child = fetch(`${proxy.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5", previous_response_id: "resp_parent", input: "child" }),
    }).then((r) => r.status);
    expect(await child).toBe(200);
    expect(seen).toEqual(["parent", "child"]);
    releaseParent.resolve();
    await parent;
    expect(await proxy.drainRecordings(2000)).toMatchObject({ drained: true, pending: 0 });
  });
});

/*
 * S06, part 2: a client that stops reading pauses the upstream response (backpressure). If the
 * rest of the reply reaches Node's buffer and the client then leaves, destroying the paused
 * response can drop the buffered bytes and still end it as complete, so a cut body was parsed
 * (a false "unreadable", or a bogus unterminated turn). A response whose client left before it
 * ended is now never recorded. Node 24 on this test's loopback socket does not reproduce the
 * dropped buffer (the reply is still incomplete when the client leaves), so this case guards the
 * outcome both paths must give rather than demonstrating the drop.
 */
describe("S06: a client that leaves while the reply is paused for backpressure", () => {
  it("records nothing, and counts nothing as unreadable", async () => {
    const big = JSON.stringify({ ...RESPONSE("resp_big"), output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "x".repeat(4 * 1024 * 1024) }] }] });
    const sent = deferred();
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(big)) });
      res.end(big, () => sent.resolve());
    });
    cleanups.push(() => closeServer(upstream.server));
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s-s06b", upstreamOpenAi: upstream.url });
    cleanups.push(() => proxy.close({ drainTimeoutMs: 100 }));
    const port = Number(new URL(proxy.url).port);

    const json = JSON.stringify({ model: "gpt-5", input: "hi" });
    const sock = connect(port, "127.0.0.1");
    const closed = new Promise<void>((r) => sock.on("close", () => r()));
    sock.on("error", () => {});
    sock.pause(); // never read: the proxy's writes back up
    sock.write(
      `POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`
    );
    // The proxy stops reading the upstream while this client is paused, so the upstream finishes
    // sending only if the OS socket buffers hold the whole reply (Linux, Windows); macOS's smaller
    // loopback buffers do not. Either way the reply is paused for backpressure when the client leaves.
    await Promise.race([sent.promise, new Promise((r) => setTimeout(r, 1000))]);
    await new Promise((r) => setTimeout(r, 200));
    sock.destroy();
    await closed;

    const drain = await proxy.drainRecordings(3000);
    expect(drain).toMatchObject({ drained: true, pending: 0, unreadable: 0, failed: 0 });
    expect(store.listSessions().flatMap((s) => store.getSessionTurns(s.id))).toEqual([]);
  });
});
