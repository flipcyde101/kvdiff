import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { KvStore } from "../src/store.js";
import { createProxyServer, isGenerationEndpoint } from "../src/proxy/server.js";
import { parseArgs } from "../src/cli.js";
import type { TurnRecord } from "../src/types.js";
import { closeServer, deferred, readBody, startMockUpstream, waitFor, withTimeout } from "./helpers/http.js";

// M2: only the providers' generation routes are recorded, matched by their whole structure, and
// every other request streams through without being buffered.
describe("M2: exact generation routes and streaming passthrough", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it("matches whole route structures, not suffixes", () => {
    const yes: Array<[Parameters<typeof isGenerationEndpoint>[0], string]> = [
      ["openai", "/v1/chat/completions"],
      ["openai", "/v1/responses"],
      ["openai", "/v1/completions"],
      ["openai", "/chat/completions"],
      ["openai", "/v1/responses/"],
      ["local-openai", "/v1/chat/completions"],
      ["local-openai", "/completion"],
      ["local-openai", "/completions"],
      ["anthropic", "/v1/messages"],
      ["gemini", "/v1beta/models/gemini-2.5-pro:generateContent"],
      ["gemini", "/v1/models/gemini-2.5-flash:streamGenerateContent"],
      ["gemini", "/v1/projects/p1/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent"],
    ];
    for (const [provider, path] of yes) expect(isGenerationEndpoint(provider, path), `${provider} ${path}`).toBe(true);

    const no: Array<[Parameters<typeof isGenerationEndpoint>[0], string]> = [
      ["openai", "/internal/survey/responses"],
      ["openai", "/internal/v1/chat/completions"],
      ["openai", "/v1/responses/resp_1"],
      ["openai", "/v1/responses/resp_1/cancel"],
      ["openai", "/v1/embeddings"],
      ["openai", "/completion"],
      ["local-openai", "/api/survey/completion"],
      ["anthropic", "/v1/messages/count_tokens"],
      ["anthropic", "/v1/messages/batches"],
      ["anthropic", "/inbox/messages"],
      ["anthropic", "/messages"],
      ["gemini", "/v1beta/models/gemini-2.5-pro:countTokens"],
      ["gemini", "/proxy/models/gemini-2.5-pro:generateContent"],
    ];
    for (const [provider, path] of no) expect(isGenerationEndpoint(provider, path), `${provider} ${path}`).toBe(false);
  });

  it("accepts a configured route prefix and nothing else in front of the route", () => {
    expect(isGenerationEndpoint("openai", "/gw/v1/chat/completions", "/gw")).toBe(true);
    expect(isGenerationEndpoint("openai", "/gw/v1/chat/completions", "/gw/")).toBe(true);
    expect(isGenerationEndpoint("anthropic", "/gw/v1/messages", "gw")).toBe(true);
    expect(isGenerationEndpoint("openai", "/v1/chat/completions", "/gw")).toBe(true);
    expect(isGenerationEndpoint("openai", "/other/v1/chat/completions", "/gw")).toBe(false);
    expect(isGenerationEndpoint("openai", "/gw/survey/responses", "/gw")).toBe(false);
    expect(parseArgs(["serve", "--route-prefix", "/gw"]).routePrefix).toBe("/gw");
  });

  async function setup(maxRequestBytes?: number) {
    const seen: Array<{ path: string; bytes: number }> = [];
    const firstChunk = deferred();
    const upstream = await startMockUpstream(async (req, res) => {
      req.once("data", () => firstChunk.resolve());
      const body = await readBody(req);
      seen.push({ path: req.url ?? "", bytes: body.length });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ok", usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } } }));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-routes",
      upstreamOpenAi: upstream.url,
      maxRequestBytes,
      onTurnRecorded: (t) => recorded.push(t),
    });
    cleanups.push(() => proxy.close());
    return { proxy, store, seen, recorded, firstChunk };
  }

  const chat = JSON.stringify({ model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] });

  it("does not record a successful POST to a gateway path that only ends like a generation route", async () => {
    const { proxy, store, recorded } = await setup();
    for (const path of ["/internal/survey/responses", "/v1/chat/completions"]) {
      const r = await fetch(`${proxy.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: chat });
      expect(r.status).toBe(200);
      await r.text();
    }
    await waitFor(() => recorded.length >= 1, 3000, "the chat turn");
    const turns = store.getSessionTurns("s-routes");
    expect(turns.map((t) => t.endpoint)).toEqual(["/v1/chat/completions"]);
  });

  it("passes a non-generation upload larger than the inspection limit through unchanged", async () => {
    const { proxy, seen } = await setup(1024);
    const upload = new Uint8Array(256 * 1024).fill(97);
    const r = await fetch(`${proxy.url}/v1/files`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: upload });
    expect(r.status).toBe(200);
    await r.text();
    expect(seen).toEqual([{ path: "/v1/files", bytes: upload.length }]);

    // Generation requests over the limit are still refused with an explicit error.
    const big = JSON.stringify({ model: "gpt-4.1", messages: [{ role: "user", content: "x".repeat(4096) }] });
    const g = await fetch(`${proxy.url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: big });
    expect(g.status).toBe(413);
    expect(await g.json()).toMatchObject({ error: "kvdiff_payload_too_large" });
  });

  it("streams a non-generation request body to the upstream before the client has finished sending it", async () => {
    const { proxy, seen, firstChunk } = await setup();
    const url = new URL(`${proxy.url}/v1/uploads/part`);
    const done = new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: url.hostname, port: url.port, method: "POST", path: url.pathname, headers: { "content-type": "application/octet-stream" } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        }
      );
      req.on("error", reject);
      req.write(Buffer.alloc(1024, 1));
      // The second half is only sent once the upstream has already received the first one.
      withTimeout(firstChunk.promise, 3000, "the first chunk at the upstream").then(
        () => req.end(Buffer.alloc(1024, 2)),
        (err) => {
          req.destroy();
          reject(err);
        }
      );
    });
    expect(await done).toBe(200);
    expect(seen).toEqual([{ path: "/v1/uploads/part", bytes: 2048 }]);
  });
});
