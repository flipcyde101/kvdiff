import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { acceptsPromptCacheKey, healRequestPayload } from "../src/heal/canonicalize.js";

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function startCapturingUpstream(): Promise<{ server: http.Server; url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "ok", usage: { prompt_tokens: 10, completion_tokens: 1 } }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("bad addr");
      resolve({ server, url: `http://127.0.0.1:${addr.port}`, seen });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Sends exact bytes and resolves once the response is fully read, so the upstream capture is complete. */
async function post(base: string, path: string, body: Buffer, headers: Record<string, string> = {}): Promise<number> {
  const r = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: new Uint8Array(body),
  });
  await r.text();
  return r.status;
}

const HEAL_MODES = [
  { name: "--heal", opts: { heal: true } },
  { name: "--heal-cache-key", opts: { heal: false, healCacheKey: true } },
  { name: "--heal-timestamps", opts: { heal: false, healTimestamps: true } },
] as const;

// Shuffled tools, a big integer, pretty whitespace and an escape: anything a healer could touch
const NON_GENERATION_BODY = Buffer.from(
  '{\n  "model": "text-embedding-3-small",\n  "input": "Current time: 2026-12-17T10:00:00Z",\n  "tools": [{"name":"z"}, {"name":"a"}],\n  "dimensions": 9007199254740993,\n  "user": "caf\\u00e9"\n}',
  "utf8"
);

describe("H8: healing only touches supported generation requests", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function setup(opts: Record<string, unknown>) {
    const upstream = await startCapturingUpstream();
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(async () => store.close());
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-h8",
      upstreamOpenAi: upstream.url,
      upstreamAnthropic: upstream.url,
      ...opts,
    });
    cleanups.push(() => proxy.close());
    return { upstream, proxy };
  }

  for (const mode of HEAL_MODES) {
    it(`${mode.name}: forwards non-generation OpenAI and Anthropic requests byte-for-byte with original headers`, async () => {
      const { upstream, proxy } = await setup(mode.opts);
      const gz = gzipSync(NON_GENERATION_BODY);

      expect(await post(proxy.url, "/v1/embeddings", NON_GENERATION_BODY)).toBe(200);
      expect(await post(proxy.url, "/v1/moderations", NON_GENERATION_BODY)).toBe(200);
      expect(await post(proxy.url, "/v1/embeddings", gz, { "content-encoding": "gzip" })).toBe(200);
      expect(
        await post(proxy.url, "/v1/messages/count_tokens", NON_GENERATION_BODY, { "anthropic-version": "2023-06-01" })
      ).toBe(200);

      expect(upstream.seen.map((s) => s.url)).toEqual([
        "/v1/embeddings",
        "/v1/moderations",
        "/v1/embeddings",
        "/v1/messages/count_tokens",
      ]);
      for (const [i, s] of upstream.seen.entries()) {
        const expected = i === 2 ? gz : NON_GENERATION_BODY;
        expect(s.body.equals(expected)).toBe(true);
        expect(s.headers["content-length"]).toBe(String(expected.length));
      }
      expect(upstream.seen[2].headers["content-encoding"]).toBe("gzip");
      expect(upstream.seen[0].body.toString("utf8")).not.toContain("prompt_cache_key");
    });

    it(`${mode.name}: forwards a generation request with nothing to heal byte-for-byte`, async () => {
      const { upstream, proxy } = await setup(mode.opts);
      // Already carries a caller key and sorted tools, pretty-printed, with a big integer
      const body = Buffer.from(
        '{\n  "model": "gpt-5",\n  "prompt_cache_key": "caller",\n  "seed": 9007199254740993,\n  "tools": [{"type":"function","function":{"name":"a"}}, {"type":"function","function":{"name":"b"}}],\n  "messages": [{"role": "user", "content": "h\\u00e9llo"}]\n}',
        "utf8"
      );
      expect(await post(proxy.url, "/v1/chat/completions", body)).toBe(200);
      expect(upstream.seen).toHaveLength(1);
      expect(upstream.seen[0].body.equals(body)).toBe(true);
      expect(upstream.seen[0].headers["content-length"]).toBe(String(body.length));
    });
  }

  it("--heal-cache-key: injects prompt_cache_key only on chat/completions and responses", async () => {
    const { upstream, proxy } = await setup({ heal: false, healCacheKey: true });
    const chat = Buffer.from('{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}', "utf8");
    const responses = Buffer.from('{"model":"gpt-5","input":"hi"}', "utf8");
    const legacy = Buffer.from('{"model":"gpt-3.5-turbo-instruct","prompt":"hi"}', "utf8");

    await post(proxy.url, "/v1/chat/completions", chat);
    await post(proxy.url, "/v1/responses", responses);
    await post(proxy.url, "/v1/completions", legacy);

    expect(upstream.seen[0].body.toString("utf8")).toBe(
      '{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"prompt_cache_key":"kvdiff-s-h8"}'
    );
    expect(upstream.seen[0].headers["content-length"]).toBe(String(upstream.seen[0].body.length));
    expect(upstream.seen[1].body.toString("utf8")).toBe('{"model":"gpt-5","input":"hi","prompt_cache_key":"kvdiff-s-h8"}');
    expect(upstream.seen[2].body.equals(legacy)).toBe(true);
  });

  it("--heal: reorders tools on a generation request losslessly and fixes content-length", async () => {
    const { upstream, proxy } = await setup({ heal: true });
    const z = '{"name":"z_tool","input_schema":{"type":"object","properties":{"n":{"enum":[9007199254740993]}}}}';
    const a = '{"name":"a_tool","input_schema":{"properties":{},"type":"object"}}';
    const body = Buffer.from(`{"model":"claude-sonnet-4-5","max_tokens":1.0,"tools":[${z},${a}],"messages":[]}`, "utf8");
    await post(proxy.url, "/v1/messages", body, { "anthropic-version": "2023-06-01" });
    const expected = `{"model":"claude-sonnet-4-5","max_tokens":1.0,"tools":[${a},${z}],"messages":[]}`;
    expect(upstream.seen[0].body.toString("utf8")).toBe(expected);
    expect(upstream.seen[0].headers["content-length"]).toBe(String(Buffer.byteLength(expected)));
  });

  it("acceptsPromptCacheKey and the request shape gate cache-key injection", () => {
    expect(acceptsPromptCacheKey("openai", "/v1/chat/completions")).toBe(true);
    expect(acceptsPromptCacheKey("openai", "/v1/responses/")).toBe(true);
    expect(acceptsPromptCacheKey("openai", "/v1/embeddings")).toBe(false);
    expect(acceptsPromptCacheKey("openai", "/v1/completions")).toBe(false);
    expect(acceptsPromptCacheKey("local-openai", "/v1/chat/completions")).toBe(false);
    expect(acceptsPromptCacheKey("anthropic", "/v1/messages")).toBe(false);
    const noShape = Buffer.from('{"model":"gpt-5","file_id":"f1"}', "utf8");
    const res = healRequestPayload("openai", noShape, { sortTools: false, cacheKey: "k" });
    expect(res.changes).toEqual([]);
    expect(res.body.equals(noShape)).toBe(true);
  });
  it("operation-specific shapes: a recognized route with the wrong request shape is forwarded byte-for-byte", async () => {
    const { upstream, proxy } = await setup({ heal: true, healCacheKey: true });
    const tools = '"tools":[{"type":"function","function":{"name":"z"}},{"type":"function","function":{"name":"a"}}]';
    const cases: Array<[string, string]> = [
      // custom gateway payload at a chat route: `input` is not a chat request
      ["/v1/chat/completions", '{"input":"custom gateway operation"}'],
      // chat messages sent to the Responses route
      ["/v1/responses", '{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}'],
      // incorrectly typed fields
      ["/v1/chat/completions", `{"model":"gpt-5","messages":"hi",${tools}}`],
      ["/v1/responses", `{"model":"gpt-5","input":{"text":"hi"},${tools}}`],
      // legacy completions take no tools and no prompt_cache_key
      ["/v1/completions", `{"model":"gpt-3.5-turbo-instruct","prompt":"hi",${tools}}`],
      // unsupported message elements (H8): the outer array alone does not make a chat request
      ["/v1/chat/completions", `{"model":"gpt-5","messages":["hi",{"content":"no role"}],${tools}}`],
      ["/v1/responses", `{"model":"gpt-5","input":[1,{"role":"user","content":"x"}],${tools}}`],
    ];
    for (const [path, body] of cases) await post(proxy.url, path, Buffer.from(body, "utf8"));
    expect(upstream.seen).toHaveLength(cases.length);
    for (const [i, [, body]] of cases.entries()) {
      expect(upstream.seen[i].body.toString("utf8"), cases[i][0]).toBe(body);
    }
  });

  it("anthropic and gemini routes require their own request shapes before tool sorting", async () => {
    const upstream = await startCapturingUpstream();
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(async () => store.close());
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: true,
      defaultSessionId: "s-h8b",
      upstreamAnthropic: upstream.url,
      upstreamGemini: upstream.url,
    });
    cleanups.push(() => proxy.close());
    const anthropicNoMessages = '{"model":"claude-sonnet-4-5","tools":[{"name":"z"},{"name":"a"}],"prompt":"hi"}';
    const geminiNoContents = '{"tools":[{"functionDeclarations":[{"name":"z"},{"name":"a"}]}],"input":"x"}';
    await post(proxy.url, "/v1/messages", Buffer.from(anthropicNoMessages), { "anthropic-version": "2023-06-01" });
    await post(proxy.url, "/v1beta/models/gemini-2.5-pro:generateContent", Buffer.from(geminiNoContents));
    expect(upstream.seen.map((s) => s.body.toString("utf8"))).toEqual([anthropicNoMessages, geminiNoContents]);
  });

  it.each([
    ["--heal-cache-key", { heal: false, healCacheKey: true }],
    ["--heal-timestamps", { heal: false, healTimestamps: true }],
  ] as const)("%s alone never reorders unsorted tools", async (_name, opts) => {
    const { upstream, proxy } = await setup(opts);
    const body = '{"model":"gpt-5","tools":[{"type":"function","function":{"name":"z"}},{"type":"function","function":{"name":"a"}}],"messages":[{"role":"user","content":"hi"}]}';
    await post(proxy.url, "/v1/chat/completions", Buffer.from(body));
    const sent = upstream.seen[0].body.toString("utf8");
    expect(sent.indexOf('"name":"z"')).toBeLessThan(sent.indexOf('"name":"a"'));
  });

  it("healRequestPayload honours the operation it is given", () => {
    // Valid Chat Completions tools (round 4, H8: a tool without `type` is not one, and is never healed)
    const chatShaped = Buffer.from('{"model":"gpt-5","tools":[{"type":"function","function":{"name":"z"}},{"type":"function","function":{"name":"a"}}],"messages":[]}', "utf8");
    expect(healRequestPayload("openai", chatShaped, { operation: "openai.completions", cacheKey: "k" }).changes).toEqual([]);
    // a chat-shaped body is not a Responses request: nothing is transformed
    expect(healRequestPayload("openai", chatShaped, { operation: "openai.responses", cacheKey: "k" }).changes).toEqual([]);
    expect(healRequestPayload("openai", chatShaped, { operation: "openai.chat", cacheKey: "k" }).changes).toEqual([
      "reordered 2 tool definitions by name",
      "injected stable prompt_cache_key (k)",
    ]);
  });
});
