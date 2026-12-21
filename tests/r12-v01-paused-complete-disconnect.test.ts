import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import { deferred, waitFor, withTimeout } from "./helpers/http.js";

/*
 * Neon round 6 V01: a client left while kvdiff had paused a complete upstream response for
 * backpressure. When the upstream had already closed its connection (`Connection: close`, or a
 * server that hangs up after the last chunk), Node had marked the upstream request destroyed, so
 * `upstreamReq.destroy()` was a no-op: the paused response never resumed, never ended and never
 * closed, and the pending recording leaked. drainRecordings() then timed out (gates exit 3) and
 * close() waited for its whole drain timeout.
 *
 * The stalled client is simulated by making the proxy's first large write report backpressure
 * without a later "drain", which is what a client that stops reading looks like to the proxy.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

const BODY = JSON.stringify({
  id: "chatcmpl-v01",
  object: "chat.completion",
  model: "gpt-4o",
  choices: [{ index: 0, message: { role: "assistant", content: "x".repeat(40_000) }, finish_reason: "stop" }],
  usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } },
});

/** A raw upstream that writes one complete chunked response in a single write, then optionally hangs up. */
async function rawUpstream(hangUp: boolean): Promise<{ url: string; closed: Promise<void>; server: Server }> {
  const closed = deferred();
  const server = createServer((s: Socket) => {
    s.on("close", () => closed.resolve());
    s.once("data", () => {
      const buf = Buffer.from(BODY, "utf8");
      const first = buf.subarray(0, 30_000);
      const rest = buf.subarray(30_000);
      const chunk = (b: Buffer) => Buffer.concat([Buffer.from(`${b.length.toString(16)}\r\n`), b, Buffer.from("\r\n")]);
      s.write(
        Buffer.concat([
          Buffer.from(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n" +
              (hangUp ? "connection: close\r\n" : "") +
              "\r\n"
          ),
          chunk(first),
          chunk(rest),
          Buffer.from("0\r\n\r\n"),
        ])
      );
      if (hangUp) s.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address() as { port: number };
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        server.close(() => r());
      })
  );
  return { url: `http://127.0.0.1:${addr.port}`, closed: closed.promise, server };
}

function stallFirstLargeWrite(): Promise<void> {
  const stalled = deferred();
  const original = http.ServerResponse.prototype.write;
  let done = false;
  vi.spyOn(http.ServerResponse.prototype, "write").mockImplementation(function (
    this: http.ServerResponse,
    ...args: Parameters<typeof original>
  ) {
    const ok = (original as (...a: unknown[]) => boolean).apply(this, args);
    const chunk = args[0] as Buffer | string;
    if (!done && typeof chunk !== "string" && chunk.length >= 16_384) {
      done = true;
      // The client never reads again: no "drain" ever reaches the proxy.
      const emit = this.emit.bind(this);
      this.emit = ((event: string | symbol, ...rest: unknown[]) =>
        event === "drain" ? false : emit(event, ...rest)) as typeof this.emit;
      stalled.resolve();
      return false;
    }
    return ok;
  } as typeof original);
  return stalled.promise;
}

async function run(hangUp: boolean) {
  vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
  const upstream = await rawUpstream(hangUp);
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s-v01", upstreamOpenAi: upstream.url });
  cleanups.push(() => proxy.close({ drainTimeoutMs: 100 }));
  const stalled = stallFirstLargeWrite();

  const port = Number(new URL(proxy.url).port);
  const body = JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });
  const sock = connect(port, "127.0.0.1");
  sock.on("error", () => {});
  sock.write(
    `POST /v1/chat/completions HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  );
  await withTimeout(stalled, 3000, "the proxy to report backpressure");
  if (hangUp) await withTimeout(upstream.closed, 3000, "the upstream to hang up");
  // Let Node process the upstream close before the client leaves.
  await new Promise((r) => setTimeout(r, 50));
  sock.destroy();
  return { proxy, store };
}

describe("V01: a client leaving a paused, complete upstream response settles its recording", () => {
  it("settles when the upstream already hung up (the leak)", async () => {
    const { proxy, store } = await run(true);
    const drained = await proxy.drainRecordings(1500);
    expect(drained.pending).toBe(0);
    expect(drained.drained).toBe(true);
    // The client left before the response was delivered: never recorded as a turn.
    expect(store.getSessionTurns("s-v01")).toHaveLength(0);
  });

  it("control: settles when the upstream keeps its connection open", async () => {
    const { proxy, store } = await run(false);
    await waitFor(async () => (await proxy.drainRecordings(50)).pending === 0, 3000, "settlement");
    expect(store.getSessionTurns("s-v01")).toHaveLength(0);
  });
});
