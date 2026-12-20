import { afterEach, describe, expect, it, vi } from "vitest";
import { gzipSync } from "node:zlib";
import { KvStore } from "../src/store.js";
import { createProxyServer, decodeBody } from "../src/proxy/server.js";
import type { TurnRecord } from "../src/types.js";
import { closeServer, readBody, startMockUpstream, waitFor } from "./helpers/http.js";

// M10: a request body kvdiff cannot decode must never be read as prompt text. It is forwarded
// unchanged, left out of recording, and the reason is logged with a stable code.
describe("M10: request body decoding outcomes", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it("classifies decode outcomes", () => {
    const json = Buffer.from(JSON.stringify({ a: 1 }));
    expect(decodeBody(json, undefined, 1024)).toMatchObject({ status: "identity" });
    expect(decodeBody(json, "identity", 1024)).toMatchObject({ status: "identity" });
    const ok = decodeBody(gzipSync(json), "gzip", 1024);
    expect(ok.status).toBe("decoded");
    expect(ok.status === "decoded" && ok.body.equals(json)).toBe(true);
    expect(decodeBody(gzipSync(Buffer.alloc(4096, 32)), "gzip", 1024)).toMatchObject({
      status: "too_large",
      reason: "decoded_too_large",
    });
    expect(decodeBody(Buffer.from("not gzip"), "gzip", 1024)).toMatchObject({ status: "corrupt", reason: "decode_corrupt" });
    expect(decodeBody(json, "zstd", 1024)).toMatchObject({ status: "unsupported", reason: "encoding_unsupported" });
  });

  async function setup(maxRequestBytes: number) {
    const seen: Array<{ body: Buffer; encoding: string | undefined }> = [];
    const upstream = await startMockUpstream(async (req, res) => {
      const body = await readBody(req);
      seen.push({ body, encoding: req.headers["content-encoding"] as string | undefined });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 },
        })
      );
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-dec",
      upstreamAnthropic: upstream.url,
      maxRequestBytes,
      onTurnRecorded: (t) => recorded.push(t),
    });
    cleanups.push(() => proxy.close());
    return { proxy, store, seen, recorded };
  }

  const post = (url: string, body: Buffer, encoding?: string) =>
    fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        ...(encoding ? { "content-encoding": encoding } : {}),
      },
      body: new Uint8Array(body),
    }).then(async (r) => {
      await r.text();
      return r.status;
    });

  it.each([
    ["decoded size over the limit", "gzip", () => gzipSync(Buffer.from(JSON.stringify({ model: "claude-sonnet-4-5", pad: " ".repeat(8192) }))), "request_decoded_too_large"],
    ["corrupt gzip", "gzip", () => Buffer.from('{"model":"claude-sonnet-4-5","messages":[]}'), "request_decode_corrupt"],
    ["unsupported encoding", "zstd", () => Buffer.from('{"model":"claude-sonnet-4-5","messages":[]}'), "request_encoding_unsupported"],
  ])("%s (%s): forwards the bytes unchanged, records nothing and logs the reason", async (_name, encoding, makeBody, code) => {
    const logs: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      logs.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);

    const { proxy, store, seen, recorded } = await setup(4096);
    const body = makeBody();
    expect(await post(proxy.url, body, encoding)).toBe(200);
    expect(seen[0].body.equals(body)).toBe(true);
    expect(seen[0].encoding).toBe(encoding);

    // A plain follow-up request is recorded; once it is, the first one has been fully handled.
    expect(await post(proxy.url, Buffer.from(JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] })))).toBe(200);
    await waitFor(() => recorded.length >= 1, 3000, "the follow-up turn");
    const turns = store.getSessionTurns("s-dec");
    expect(turns).toHaveLength(1);
    expect(turns[0].rawRequestBody).toContain('"content":"hi"');
    expect(logs.join("")).toContain(code);
  });
});
