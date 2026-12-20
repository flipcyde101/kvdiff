import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import { createProxyServer, isGenerationEndpoint } from "../src/proxy/server.js";
import { healRequestPayload } from "../src/heal/canonicalize.js";
import { cacheTtlMs, diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { findSectionBreak } from "../src/diff/sections.js";
import { highlightSnippetAt } from "../src/diff/highlight.js";

function startMockUpstream(handler: http.RequestListener): Promise<{ server: http.Server; url: string; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("bad addr");
      resolve({ server, url: `http://127.0.0.1:${addr.port}`, port: addr.port });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe("Phase 1: Correctness, Privacy, Routing, and --heal", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("omits rawRequestBody from /__kvdiff/api/sessions/:id/turns and SSE turn events while pushing incremental summaries", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          usage: { input_tokens: 1200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 40 },
        })
      );
    });
    cleanups.push(() => closeServer(upstream.server));

    const store = new KvStore(":memory:");
    cleanups.push(async () => store.close());
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-privacy",
      upstreamAnthropic: upstream.url,
    });
    cleanups.push(() => proxy.close());

    // Subscribe to SSE before sending a turn
    const sseEvents: string[] = [];
    const sseReq = http.get(`${proxy.url}/__kvdiff/api/events`, {
      headers: { authorization: `Bearer ${proxy.accessToken}` },
    });
    cleanups.push(async () => {
      sseReq.destroy();
    });

    const sseConnected = new Promise<void>((resolve) => {
      sseReq.on("response", (res) => {
        res.on("data", (chunk: Buffer) => {
          sseEvents.push(chunk.toString("utf8"));
          if (sseEvents.join("").includes('"type":"connected"')) resolve();
        });
      });
    });
    await sseConnected;

    const secretMarker = "SUPER_SECRET_USER_PROMPT_TOKEN_99999";
    const resp = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: secretMarker }],
      }),
    });
    expect(resp.status).toBe(200);
    await resp.text();
    expect(await proxy.drainRecordings(3000)).toEqual({ drained: true, pending: 0, failed: 0, unreadable: 0 });

    // HTTP turns endpoint must NOT expose rawRequestBody
    const apiResp = await fetch(`${proxy.url}/__kvdiff/api/sessions/s-privacy/turns`, {
      headers: { authorization: `Bearer ${proxy.accessToken}` },
    });
    expect(apiResp.status).toBe(200);
    const apiBody = await apiResp.text();
    expect(apiBody).not.toContain("rawRequestBody");
    expect(apiBody).not.toContain(secretMarker);
    const turns = JSON.parse(apiBody) as Array<Record<string, unknown>>;
    expect(turns).toHaveLength(1);
    expect(turns[0].turnIndex).toBe(1);

    // SSE turn push must carry turn + session summaries without rawRequestBody
    const sseAll = sseEvents.join("");
    expect(sseAll).toContain('"type":"turn"');
    expect(sseAll).toContain('"session":{"id":"s-privacy"');
    expect(sseAll).not.toContain("rawRequestBody");
    expect(sseAll).not.toContain(secretMarker);
  });

  it("blocks non-loopback Host/Origin headers (DNS rebinding) and non-GET methods on /__kvdiff/*", async () => {
    const store = new KvStore(":memory:");
    cleanups.push(async () => store.close());
    const proxy = await createProxyServer({
      store,
      port: 0,
      host: "127.0.0.1",
      heal: false,
      defaultSessionId: "s-host",
    });
    cleanups.push(() => proxy.close());

    const sendRaw = (method: string, path: string, headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: proxy.port, method, path, headers },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        );
        req.on("error", reject);
        req.end();
      });

    expect(await sendRaw("GET", "/__kvdiff/api/sessions", { Host: `evil.example:${proxy.port}` })).toBe(403);
    expect(
      await sendRaw("GET", "/__kvdiff/api/sessions", {
        Host: `127.0.0.1:${proxy.port}`,
        Origin: "https://evil.example",
      })
    ).toBe(403);
    expect(await sendRaw("POST", "/__kvdiff/api/sessions", { Host: `127.0.0.1:${proxy.port}` })).toBe(405);
    // Loopback alone is not enough: the session API also needs the access token (see api-auth.test.ts).
    expect(await sendRaw("GET", "/__kvdiff/api/sessions", { Host: `127.0.0.1:${proxy.port}` })).toBe(401);
    const auth = { Authorization: `Bearer ${proxy.accessToken}` };
    expect(await sendRaw("GET", "/__kvdiff/api/sessions", { ...auth, Host: `127.0.0.1:${proxy.port}` })).toBe(200);
    expect(await sendRaw("GET", "/__kvdiff/api/sessions", { ...auth, Host: `localhost:${proxy.port}` })).toBe(200);
  });

  it("only records explicit generation endpoints and proxies /v1/files, /v1/batches, /v1/embeddings untouched", async () => {
    expect(isGenerationEndpoint("anthropic", "/v1/messages")).toBe(true);
    expect(isGenerationEndpoint("anthropic", "/v1/messages/count_tokens")).toBe(false);
    expect(isGenerationEndpoint("anthropic", "/v1/messages/batches")).toBe(false);
    expect(isGenerationEndpoint("openai", "/v1/chat/completions")).toBe(true);
    expect(isGenerationEndpoint("openai", "/v1/responses")).toBe(true);
    expect(isGenerationEndpoint("openai", "/v1/responses/resp_1/cancel")).toBe(false);
    expect(isGenerationEndpoint("openai", "/v1/files")).toBe(false);
    expect(isGenerationEndpoint("openai", "/v1/batches")).toBe(false);
    expect(isGenerationEndpoint("openai", "/v1/embeddings")).toBe(false);
    expect(isGenerationEndpoint("local-openai", "/completion")).toBe(true);
    expect(isGenerationEndpoint("gemini", "/v1beta/models/gemini-2.5-pro:generateContent")).toBe(true);
    expect(isGenerationEndpoint("gemini", "/v1beta/models/gemini-2.5-pro:countTokens")).toBe(false);

    const seenPaths: string[] = [];
    const upstream = await startMockUpstream((req, res) => {
      seenPaths.push(req.url ?? "");
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ok", usage: { prompt_tokens: 100, completion_tokens: 5 } }));
    });
    cleanups.push(() => closeServer(upstream.server));

    const store = new KvStore(":memory:");
    cleanups.push(async () => store.close());
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-allow",
      upstreamOpenAi: upstream.url,
    });
    cleanups.push(() => proxy.close());

    for (const path of ["/v1/files", "/v1/batches", "/v1/embeddings", "/v1/chat/completions"]) {
      const r = await fetch(`${proxy.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(r.status).toBe(200);
      await r.text();
    }

    expect(await proxy.drainRecordings(3000)).toEqual({ drained: true, pending: 0, failed: 0, unreadable: 0 });
    expect(seenPaths).toEqual(["/v1/files", "/v1/batches", "/v1/embeddings", "/v1/chat/completions"]);
    const turns = store.getSessionTurns("s-allow");
    expect(turns).toHaveLength(1);
    expect(turns[0].endpoint).toBe("/v1/chat/completions");
  });

  it("preserves upstream base query parameters and blocks self-target listener loops", async () => {
    let seenUrl = "";
    const upstream = await startMockUpstream((req, res) => {
      seenUrl = req.url ?? "";
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 2 } }));
    });
    cleanups.push(() => closeServer(upstream.server));

    const store = new KvStore(":memory:");
    cleanups.push(async () => store.close());
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-query",
      upstreamOpenAi: `${upstream.url}/openai/deployments/d1?api-version=2024-10-21&tier=base`,
      upstreamOpenAiIsClientBase: true,
    });
    cleanups.push(() => proxy.close());

    const r = await fetch(`${proxy.url}/v1/chat/completions?tier=override&extra=1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", messages: [] }),
    });
    expect(r.status).toBe(200);
    await r.text();
    expect(seenUrl).toBe("/openai/deployments/d1/chat/completions?api-version=2024-10-21&tier=override&extra=1");

    // Self-target checks on a free port: direct loopback, localhost, wildcard 0.0.0.0, IPv4-mapped
    // IPv6. (An occupied port is reported as in use instead; see routing-loops.test.ts.)
    const probe = http.createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const freePort = (probe.address() as { port: number }).port;
    await closeServer(probe);
    for (const badUrl of [
      `http://127.0.0.1:${freePort}`,
      `http://localhost:${freePort}/v1`,
      `http://0.0.0.0:${freePort}`,
      `http://[::ffff:127.0.0.1]:${freePort}`,
    ]) {
      await expect(
        createProxyServer({
          store,
          port: freePort,
          host: "127.0.0.1",
          heal: false,
          defaultSessionId: "s-loop",
          upstreamOpenAi: badUrl,
        })
      ).rejects.toThrow(/Refusing self-target/);
    }
  });

  it("propagates mid-stream upstream TCP reset as a stream error and does not record truncated turns", async () => {
    // The upstream resets only after the client has the first frame, so the error is the reset
    // of a live stream, not a failure before streaming started.
    let firstFrameSeen!: () => void;
    const clientHasFirstFrame = new Promise<void>((r) => (firstFrameSeen = r));
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":500}}}\n\n');
      void clientHasFirstFrame.then(() => res.socket?.destroy());
    });
    cleanups.push(() => closeServer(upstream.server));

    const store = new KvStore(":memory:");
    cleanups.push(async () => store.close());
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-reset",
      upstreamAnthropic: upstream.url,
    });
    cleanups.push(() => proxy.close());

    const resp = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, messages: [{ role: "user", content: "hi" }] }),
      signal: AbortSignal.timeout(5000),
    });
    expect(resp.status).toBe(200);
    const reader = resp.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(Buffer.from(first.value!).toString("utf8")).toContain('"type":"message_start"');
    firstFrameSeen();

    // After the first frame, the reset surfaces as a stream error, never as a clean end, and it is
    // the upstream reset, not this test's own 5 s client timeout firing.
    const resetAt = Date.now();
    const rest = (async () => {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return "ended cleanly";
      }
    })();
    const err = await rest.then(
      () => null,
      (e: Error) => e
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.name).not.toMatch(/AbortError|TimeoutError/);
    expect(Date.now() - resetAt).toBeLessThan(4000);

    expect(await proxy.drainRecordings(3000)).toEqual({ drained: true, pending: 0, failed: 0, unreadable: 0 });
    expect(store.getSessionTurns("s-reset")).toHaveLength(0);
  });

  it("detects MODEL_CHANGED live through the proxy and isolates concurrent same-model subagents", async () => {
    let call = 0;
    const upstream = await startMockUpstream((req, res) => {
      call++;
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
        // Turn 1 (main sonnet warm), Turn 2 (subagent sonnet warm), Turn 3 (main sonnet hit), Turn 4 (main opus miss)
        const usage =
          call === 3
            ? { input_tokens: 500, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 0, output_tokens: 50 }
            : { input_tokens: 40_500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ model: body.model, usage }));
      });
    });
    cleanups.push(() => closeServer(upstream.server));

    const store = new KvStore(":memory:");
    cleanups.push(async () => store.close());
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-threads",
      upstreamAnthropic: upstream.url,
    });
    cleanups.push(() => proxy.close());

    const post = (body: unknown) =>
      fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify(body),
      }).then((r) => r.text());

    // Turn 1: Main conversation on Sonnet
    await post({
      model: "claude-sonnet-4-5",
      system: "Main coding agent",
      messages: [{ role: "user", content: "Fix the auth bug" }],
    });

    // Turn 2: Concurrent subagent using the SAME model but different prompt/task
    await post({
      model: "claude-sonnet-4-5",
      system: "Explore subagent",
      messages: [{ role: "user", content: "Search for login handlers" }],
    });

    // Turn 3: Main conversation continues on Sonnet -> must match Turn 1 (not Turn 2 subagent)
    await post({
      model: "claude-sonnet-4-5",
      system: "Main coding agent",
      messages: [
        { role: "user", content: "Fix the auth bug" },
        { role: "assistant", content: "Investigating." },
        { role: "user", content: "Run tests" },
      ],
    });

    // Turn 4: Main conversation switches to Opus -> must match Turn 3 and report MODEL_CHANGED
    await post({
      model: "claude-opus-4-5",
      system: "Main coding agent",
      messages: [
        { role: "user", content: "Fix the auth bug" },
        { role: "assistant", content: "Investigating." },
        { role: "user", content: "Run tests" },
        { role: "assistant", content: "Passing." },
        { role: "user", content: "Review deeply" },
      ],
    });

    await new Promise((r) => setTimeout(r, 40));
    const turns = store.getSessionTurns("s-threads");
    expect(turns).toHaveLength(4);
    expect(turns[0].diagnosis.kind).toBe("FIRST_TURN");
    expect(turns[1].diagnosis.kind).toBe("FIRST_TURN");
    expect(turns[2].diagnosis.kind).toBe("NONE");
    expect(turns[2].diagnosis.prevTurnIndex).toBe(1);
    expect(turns[3].diagnosis.kind).toBe("MODEL_CHANGED");
    expect(turns[3].diagnosis.prevTurnIndex).toBe(3);
  });

  it("computes accurate highlight offsets when JSON key order shifts between turns", () => {
    const prev = Buffer.from(
      JSON.stringify({
        system: "Prefix padding 12345678901234567890 Current time: 10:00",
        messages: [{ role: "user", content: "hello world" }],
      }),
      "utf8"
    );
    const curr = Buffer.from(
      JSON.stringify({
        messages: [
          { role: "user", content: "hello world" },
          { role: "assistant", content: "A very long assistant response that pushes system far downstream." },
        ],
        system: "Prefix padding 12345678901234567890 Current time: 10:01",
      }),
      "utf8"
    );

    const located = findSectionBreak("anthropic", prev, curr)!;
    expect(located.section).toBe("system");
    expect(located.prevHighlightOffset).not.toBeNull();
    expect(located.currHighlightOffset).not.toBeNull();

    const prevHi = highlightSnippetAt(located.prevSnippet, located.currSnippet, located.prevHighlightOffset);
    const currHi = highlightSnippetAt(located.currSnippet, located.prevSnippet, located.currHighlightOffset);
    expect(prevHi.changed.startsWith("0")).toBe(true);
    expect(currHi.changed.startsWith("1")).toBe(true);
  });

  it("detects multi-system prompt mutations, avoids false 1h TTL from message text, and supports Gemini function_declarations", () => {
    // 1. Multiple leading system/developer messages
    const prevMulti = Buffer.from(
      JSON.stringify({
        model: "gpt-5",
        messages: [
          { role: "developer", content: "Core rules" },
          { role: "system", content: "Now: 10:00" },
          { role: "user", content: "hi" },
        ],
      }),
      "utf8"
    );
    const currMulti = Buffer.from(
      JSON.stringify({
        model: "gpt-5",
        messages: [
          { role: "developer", content: "Core rules" },
          { role: "system", content: "Now: 10:01" },
          { role: "user", content: "hi" },
          { role: "user", content: "next" },
        ],
      }),
      "utf8"
    );
    const multiBreak = findSectionBreak("openai", prevMulti, currMulti)!;
    expect(multiBreak.section).toBe("system");
    expect(multiBreak.jsonPath).toBe("$.messages[1].content");

    // 2. Mentioning "ttl": "1h" inside user message text must NOT switch Anthropic TTL to 1h
    const bodyWithTextOnly = {
      model: "claude-sonnet-4-5",
      messages: [{ role: "user", content: 'Why does {"ttl": "1h"} fail in Redis?' }],
    };
    expect(cacheTtlMs("anthropic", bodyWithTextOnly)).toBe(5 * 60_000);

    const bodyWithReal1h = {
      model: "claude-sonnet-4-5",
      tools: [{ name: "t", cache_control: { type: "ephemeral", ttl: "1h" } }],
      messages: [{ role: "user", content: "hi" }],
    };
    expect(cacheTtlMs("anthropic", bodyWithReal1h)).toBe(60 * 60_000);

    // 3. Gemini snake_case function_declarations TOOL_REORDER
    const prevGem = JSON.stringify({
      tools: [{ function_declarations: [{ name: "a_tool" }, { name: "b_tool" }] }],
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
    });
    const currGem = Buffer.from(
      JSON.stringify({
        tools: [{ function_declarations: [{ name: "b_tool" }, { name: "a_tool" }] }],
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
      }),
      "utf8"
    );
    const gemDiag = diagnoseCacheBreak({
      provider: "gemini",
      prevTurn: {
        id: 1,
        sessionId: "s",
        turnIndex: 1,
        timestampMs: 1_700_000_000_000,
        provider: "gemini",
        endpoint: "/v1beta/models/gemini-2.5-pro:generateContent",
        model: "gemini-2.5-pro",
        statusCode: 200,
        latencyMs: 100,
        healed: false,
        healChanges: [],
        usage: { inputTokens: 3000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: 3000 },
        costUsd: 0,
        diagnosis: {
          kind: "FIRST_TURN",
          byteOffset: null,
          jsonPath: null,
          prevSnippet: "",
          currSnippet: "",
          summary: "",
          wastedUsd: 0,
          cacheHitRate: 0,
        },
        rawRequestBody: prevGem,
      },
      currBody: currGem,
      currModel: "gemini-2.5-pro",
      currTimestampMs: 1_700_000_010_000,
      currUsage: { inputTokens: 3100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: 3100 },
    });
    expect(gemDiag.kind).toBe("TOOL_REORDER");
  });

  it("preserves __proto__ schema keys, Gemini function_declarations, and mid-list Anthropic cache_control in --heal", () => {
    // 1. __proto__ property preserved cleanly
    const protoPayload = Buffer.from(
      '{"model":"claude-sonnet-4-5","tools":[{"name":"inspect_obj","input_schema":{"type":"object","required":["__proto__","name"],"properties":{"name":{"type":"string"},"__proto__":{"type":"object"}}}}],"messages":[]}',
      "utf8"
    );
    const healedProto = healRequestPayload("anthropic", protoPayload);
    expect(healedProto.body.toString("utf8")).toContain('"__proto__":{"type":"object"}');

    // 2. Gemini snake_case function_declarations sorted deterministically
    const gemA = Buffer.from(
      JSON.stringify({
        tools: [{ function_declarations: [{ name: "z_fn", description: "z" }, { name: "a_fn", description: "a" }] }],
        contents: [],
      }),
      "utf8"
    );
    const gemB = Buffer.from(
      JSON.stringify({
        tools: [{ function_declarations: [{ name: "a_fn", description: "a" }, { name: "z_fn", description: "z" }] }],
        contents: [],
      }),
      "utf8"
    );
    expect(healRequestPayload("gemini", gemA).body.equals(healRequestPayload("gemini", gemB).body)).toBe(true);

    // 3. Non-final Anthropic cache_control breakpoint partitions sorting by segment
    const segmented = Buffer.from(
      JSON.stringify({
        model: "claude-sonnet-4-5",
        tools: [
          { name: "core_z" },
          { name: "core_a", cache_control: { type: "ephemeral" } },
          { name: "mcp_z" },
          { name: "mcp_a" },
        ],
        messages: [],
      }),
      "utf8"
    );
    const healedSeg = healRequestPayload("anthropic", segmented);
    const parsed = JSON.parse(healedSeg.body.toString("utf8")) as {
      tools: Array<{ name: string; cache_control?: unknown }>;
    };
    expect(parsed.tools.map((t) => t.name)).toEqual(["core_a", "core_z", "mcp_a", "mcp_z"]);
    expect(parsed.tools[1].cache_control).toEqual({ type: "ephemeral" });
    expect(parsed.tools[3].cache_control).toBeUndefined();
  });

  it("migrates an existing v0.1.2 SQLite database cleanly without losing historical turns", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-migrate-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "legacy.db");

    // Create a legacy v0.1.2 database without the new fingerprint columns
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        command TEXT,
        healed INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        provider TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        model TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        healed INTEGER NOT NULL DEFAULT 0,
        heal_changes_json TEXT NOT NULL,
        usage_json TEXT NOT NULL,
        cost_usd REAL NOT NULL,
        cache_hit_rate REAL NOT NULL,
        wasted_usd REAL NOT NULL,
        break_kind TEXT NOT NULL,
        diagnosis_json TEXT NOT NULL,
        raw_request_body TEXT NOT NULL
      );
      INSERT INTO sessions VALUES ('old-1', 'legacy session', NULL, 0, 1700000000000);
      INSERT INTO turns VALUES (
        1, 'old-1', 1, 1700000000000, 'anthropic', '/v1/messages', 'claude-sonnet-4-5',
        200, 120, 0, '[]', '{"inputTokens":100,"cacheReadTokens":0,"cacheWriteTokens":0,"outputTokens":10,"totalPromptTokens":100}',
        0.001, 0, 0, 'FIRST_TURN',
        '{"kind":"FIRST_TURN","byteOffset":null,"jsonPath":null,"prevSnippet":"","currSnippet":"","summary":"ok","wastedUsd":0,"cacheHitRate":0}',
        '{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"legacy"}]}'
      );
    `);
    legacy.close();

    const store = new KvStore(dbPath);
    cleanups.push(async () => store.close());
    const summaries = store.getSessionTurnSummaries("old-1");
    expect(summaries).toHaveLength(1);
    expect(summaries[0].model).toBe("claude-sonnet-4-5");
    expect("rawRequestBody" in summaries[0]).toBe(false);
  });
});
