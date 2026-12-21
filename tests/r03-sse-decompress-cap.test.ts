import { afterEach, describe, expect, it, vi } from "vitest";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import { closeServer, readBody, startMockUpstream } from "./helpers/http.js";

/*
 * Neon R03: a compressed event stream was decoded by a zlib stream created with
 * `maxOutputLength`, which Node applies only to its one-shot helpers. The cap never fired, so a
 * small compressed body could expand without bound in kvdiff's memory. The decoded bytes are now
 * counted: past the limit the decoder stops, the stream is not parsed and the response counts as
 * unreadable. The client still receives the provider's bytes unchanged.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

const frame = (obj: unknown) => `event: ${(obj as { type: string }).type}\ndata: ${JSON.stringify(obj)}\n\n`;

/** A complete Anthropic stream with `padBytes` of SSE comment lines in the middle. */
function stream(padBytes: number): Buffer {
  const pad = `: ${"x".repeat(1022)}\n`;
  return Buffer.from(
    frame({ type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } }) +
      pad.repeat(Math.ceil(padBytes / pad.length)) +
      "\n" +
      frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }) +
      frame({ type: "message_stop" }),
    "utf8"
  );
}

const ENCODERS: Array<[string, (b: Buffer) => Buffer]> = [
  ["gzip", gzipSync],
  ["br", brotliCompressSync],
  ["deflate", deflateSync],
];

async function run(encoding: string, compressed: Buffer, maxRequestBytes: number) {
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  const upstream = await startMockUpstream(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": encoding });
    res.end(compressed);
  });
  cleanups.push(() => closeServer(upstream.server));
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s-r03", upstreamAnthropic: upstream.url, maxRequestBytes });
  cleanups.push(() => proxy.close({ drainTimeoutMs: 500 }));
  const resp = await fetch(`${proxy.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "k", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 8, stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  // fetch decodes the body itself: the client got the provider's stream unchanged.
  const forwarded = Buffer.from(await resp.arrayBuffer());
  const drain = await proxy.drainRecordings(3000);
  return { forwarded, drain, turns: store.getSessionTurns("s-r03"), stderr: stderr.join("") };
}

describe("R03: a compressed event stream is decoded only up to the buffer limit", () => {
  it.each(ENCODERS)("%s: a stream that expands past the limit is not parsed and counts as unreadable", async (encoding, encode) => {
    const plain = stream(2 * 1024 * 1024);
    const compressed = encode(plain);
    expect(compressed.length).toBeLessThan(64 * 1024);
    const { forwarded, drain, turns, stderr } = await run(encoding, compressed, 256 * 1024);
    expect(forwarded.equals(plain)).toBe(true);
    expect(turns).toEqual([]);
    expect(drain).toMatchObject({ drained: true, unreadable: 1 });
    expect(stderr).toContain("response_decoded_too_large");
  });

  it.each(ENCODERS)("%s control: a stream within the limit is still recorded", async (encoding, encode) => {
    const { turns, drain } = await run(encoding, encode(stream(16 * 1024)), 256 * 1024);
    expect(drain).toMatchObject({ drained: true, unreadable: 0 });
    expect(turns).toHaveLength(1);
    expect(turns[0].usage.outputTokens).toBe(3);
  });
});
