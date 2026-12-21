import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseAnthropicUsage } from "../src/providers/anthropic.js";
import { parseOpenAiUsage } from "../src/providers/openai.js";
import { parseGeminiUsage } from "../src/providers/gemini.js";
import { estimateCost, lookupModelPricingInfo } from "../src/pricing.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { StreamingUsageSseParser } from "../src/proxy/sse.js";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";

function startMockUpstream(handler: http.RequestListener): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("bad addr");
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe("Phase 2: Pricing Accuracy, Usage Parsers, O(1) SSE, and Storage", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("parses Anthropic 1h vs 5m cache_creation breakdown and bills 1h writes at 2.0x base input", () => {
    const usage = parseAnthropicUsage({
      usage: {
        input_tokens: 1_000,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 100_000,
        cache_creation: {
          ephemeral_5m_input_tokens: 20_000,
          ephemeral_1h_input_tokens: 80_000,
        },
        output_tokens: 500,
      },
    });
    expect(usage.usageAvailable).toBe(true);
    expect(usage.cacheWrite5mTokens).toBe(20_000);
    expect(usage.cacheWrite1hTokens).toBe(80_000);

    // Claude Sonnet 4.5: $3 input, $0.30 read, $3.75 5m write, $6.00 1h write, $15 output
    const est = estimateCost("claude-sonnet-4-5", usage, 100_000);
    // 20k * 3.75/1M = 0.075; 80k * 6.00/1M = 0.480 -> total cache write = 0.555
    expect(est.cacheWriteCostUsd).toBeCloseTo(0.555, 10);
    expect(est.inputCostUsd).toBeCloseTo(0.003, 10);
    expect(est.outputCostUsd).toBeCloseTo(0.0075, 10);
    expect(est.costUsd).toBeCloseTo(0.5655, 10);
    // Wasted vs $0.30/1M read: 80k*(6.0-0.3)/1M + 20k*(3.75-0.3)/1M = 0.456 + 0.069 = 0.525
    expect(est.wastedUsd).toBeCloseTo(0.525, 10);
    expect(est.pricingKnown).toBe(true);
    expect(est.uncertain).toBe(false);
  });

  it("uses the dated rate card for current families and flags unknown cloud models explicitly", () => {
    // Anthropic, 2026-12-20: Opus 4.6 $5 / $6.25 5m / $10 1h / $0.50 read / $25 output
    const opus46 = lookupModelPricingInfo("claude-opus-4-6");
    expect(opus46.known).toBe(true);
    expect(opus46.rates).toEqual({ inputPer1M: 5, cacheReadPer1M: 0.5, cacheWritePer1M: 6.25, cacheWrite1hPer1M: 10, outputPer1M: 25 });

    // Opus 4 dated snapshot: $15 / $18.75 / $30 / $1.50 / $75
    const opus4Legacy = lookupModelPricingInfo("claude-opus-4-20250514");
    expect(opus4Legacy.rates).toEqual({ inputPer1M: 15, cacheReadPer1M: 1.5, cacheWritePer1M: 18.75, cacheWrite1hPer1M: 30, outputPer1M: 75 });

    const haiku45 = lookupModelPricingInfo("claude-haiku-4-5");
    expect(haiku45.rates).toEqual({ inputPer1M: 1, cacheReadPer1M: 0.1, cacheWritePer1M: 1.25, cacheWrite1hPer1M: 2, outputPer1M: 5 });

    // OpenAI Standard, 2026-12-20: gpt-5.1 $1.25 / $0.125 cached / $10 output
    const gpt51 = lookupModelPricingInfo("gpt-5.1", "openai");
    expect(gpt51.rates).toEqual({ inputPer1M: 1.25, cacheReadPer1M: 0.125, cacheWritePer1M: 1.25, outputPer1M: 10 });

    // Mini, nano and flagship tiers must not share a rate.
    expect(lookupModelPricingInfo("gpt-5.4-mini", "openai").rates.inputPer1M).toBe(0.75);
    expect(lookupModelPricingInfo("gpt-5.4-nano", "openai").rates.inputPer1M).toBe(0.2);
    expect(lookupModelPricingInfo("gpt-5.4", "openai").rates.inputPer1M).toBe(2.5);
    expect(lookupModelPricingInfo("gpt-5-unknown", "openai").known).toBe(false);

    const unknownCloud = lookupModelPricingInfo("mystery-cloud-model-9", "openai");
    expect(unknownCloud.known).toBe(false);
    expect(unknownCloud.rates.inputPer1M).toBe(0);

    const unknownLocal = lookupModelPricingInfo("my-finetune-7b", "local-openai");
    expect(unknownLocal.known).toBe(true);
    expect(unknownLocal.rates.inputPer1M).toBe(0);
  });

  it("includes Gemini thoughtsTokenCount in billed output tokens and records reasoningTokens", () => {
    const usage = parseGeminiUsage({
      usageMetadata: {
        promptTokenCount: 20_000,
        cachedContentTokenCount: 15_000,
        candidatesTokenCount: 400,
        thoughtsTokenCount: 3_600,
      },
    });
    expect(usage.usageAvailable).toBe(true);
    expect(usage.reasoningTokens).toBe(3_600);
    expect(usage.outputTokens).toBe(4_000);

    // gemini-3.1-pro-preview output (<=200K prompt) is $12/1M -> 4,000 tokens = $0.048
    const est = estimateCost("gemini-3.1-pro-preview", usage, 0, { provider: "gemini" });
    expect(est.outputCostUsd).toBeCloseTo(0.048, 10);
    // 5,000 uncached input at $2 + 15,000 cached at $0.20
    expect(est.inputCostUsd).toBeCloseTo(0.01, 10);
    expect(est.cacheReadCostUsd).toBeCloseTo(0.003, 10);
    expect(est.costUsd).toBeCloseTo(0.061, 10);
  });

  it("classifies missing OpenAI streaming usage as USAGE_UNAVAILABLE and preserves baseline for later turns", async () => {
    let call = 0;
    const upstream = await startMockUpstream((_req, res) => {
      call++;
      if (call === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            usage: { prompt_tokens: 10_000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 0 } },
          })
        );
      } else if (call === 2) {
        // Streaming response with NO usage chunk (missing stream_options.include_usage)
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            usage: {
              prompt_tokens: 10_500,
              completion_tokens: 50,
              prompt_tokens_details: { cached_tokens: 9_856 },
            },
          })
        );
      }
    });
    cleanups.push(() => closeServer(upstream.server));

    const store = new KvStore(":memory:");
    cleanups.push(async () => store.close());
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-nousage",
      upstreamOpenAi: upstream.url,
    });
    cleanups.push(() => proxy.close());

    const post = (msgs: unknown[]) =>
      fetch(`${proxy.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5", stream: call === 1, messages: msgs }),
      }).then((r) => r.text());

    await post([{ role: "user", content: "start" }]);
    await post([{ role: "user", content: "start" }, { role: "assistant", content: "ok" }, { role: "user", content: "2" }]);
    await post([
      { role: "user", content: "start" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "2" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "3" },
    ]);

    await new Promise((r) => setTimeout(r, 40));
    const turns = store.getSessionTurns("s-nousage");
    expect(turns).toHaveLength(3);
    expect(turns[1].diagnosis.kind).toBe("USAGE_UNAVAILABLE");
    expect(turns[1].usage.usageAvailable).toBe(false);
    // Turn 3 should compare against Turn 1 (skipping Turn 2 with unavailable usage) and see a clean hit
    expect(turns[2].diagnosis.kind).toBe("NONE");
    expect(turns[2].diagnosis.prevTurnIndex).toBe(1);

    const summary = store.getSessionSummary("s-nousage")!;
    expect(summary.breakCount).toBe(0);
    expect(summary.weightedCacheHitRate).toBeGreaterThan(0.9);
  });

  it("detects Anthropic PREFIX_TOO_SHORT when prompt is below model minimum and bytes are unchanged", () => {
    const prev = JSON.stringify({ model: "claude-opus-4-5", messages: [{ role: "user", content: "hi" }] });
    const curr = Buffer.from(
      JSON.stringify({
        model: "claude-opus-4-5",
        messages: [{ role: "user", content: "hi" }, { role: "user", content: "next" }],
      }),
      "utf8"
    );
    const diag = diagnoseCacheBreak({
      provider: "anthropic",
      prevTurn: {
        id: 1,
        sessionId: "s",
        turnIndex: 1,
        timestampMs: 1_700_000_000_000,
        provider: "anthropic",
        endpoint: "/v1/messages",
        model: "claude-opus-4-5",
        statusCode: 200,
        latencyMs: 50,
        healed: false,
        healChanges: [],
        usage: { inputTokens: 800, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20, totalPromptTokens: 800 },
        costUsd: 0,
        diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
        rawRequestBody: prev,
      },
      currBody: curr,
      currModel: "claude-opus-4-5",
      currTimestampMs: 1_700_000_010_000,
      currUsage: { inputTokens: 900, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20, totalPromptTokens: 900 },
    });
    expect(diag.kind).toBe("PREFIX_TOO_SHORT");
    expect(diag.wastedUsd).toBe(0);
  });

  it("extracts usage in O(1) memory across thousands of SSE delta frames", () => {
    const parser = new StreamingUsageSseParser("anthropic");
    parser.push(
      Buffer.from(
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":500,"cache_read_input_tokens":75000,"cache_creation_input_tokens":2000}}}\n\n',
        "utf8"
      )
    );
    const delta = Buffer.from('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"x"}}\n\n', "utf8");
    for (let i = 0; i < 3_000; i++) {
      parser.push(delta);
    }
    parser.push(Buffer.from('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":3000}}\n\n', "utf8"));
    const usage = parser.finishUsage();
    expect(usage.cacheReadTokens).toBe(75_000);
    expect(usage.cacheWriteTokens).toBe(2_000);
    expect(usage.outputTokens).toBe(3_000);
    expect(usage.usageAvailable).toBe(true);

    // Also verify empty OpenAI payload flags usageAvailable: false
    expect(parseOpenAiUsage([{ choices: [{ delta: { content: "hi" } }] }]).usageAvailable).toBe(false);
  });

  it("compresses large raw_request_body rows with gzip in SQLite and supports pruning", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-gz-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "compressed.db");

    const store = new KvStore(dbPath);
    const bigBody = JSON.stringify({
      model: "claude-sonnet-4-5",
      system: "Repeat rule line for compression test. ".repeat(300),
      messages: [{ role: "user", content: "hello" }],
    });
    expect(bigBody.length).toBeGreaterThan(10_000);

    for (let i = 1; i <= 4; i++) {
      store.recordTurn({
        sessionId: "s-gz",
        turnIndex: i,
        timestampMs: 1_700_000_000_000 + i * 1000,
        provider: "anthropic",
        endpoint: "/v1/messages",
        model: "claude-sonnet-4-5",
        statusCode: 200,
        latencyMs: 100,
        healed: false,
        healChanges: [],
        usage: { inputTokens: 100, cacheReadTokens: 9000, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: 9100 },
        costUsd: 0.01,
        diagnosis: { kind: i === 1 ? "FIRST_TURN" : "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "ok", wastedUsd: 0, cacheHitRate: 0.99 },
        rawRequestBody: bigBody,
      });
    }

    // Hydrated body matches byte-for-byte
    expect(store.getSessionTurns("s-gz")[0].rawRequestBody).toBe(bigBody);

    // Underlying SQLite row stored compressed blob much smaller than raw string
    const rawDb = new DatabaseSync(dbPath);
    const row = rawDb.prepare("SELECT length(raw_request_body) AS plain_len, length(raw_request_body_gz) AS gz_len FROM turns LIMIT 1").get() as {
      plain_len: number;
      gz_len: number;
    };
    rawDb.close();
    expect(row.plain_len).toBe(0);
    expect(row.gz_len).toBeGreaterThan(0);
    expect(row.gz_len).toBeLessThan(1_000);

    // Prune older bodies keeping latest 1
    const cleared = store.pruneBodiesKeepRecent(1);
    expect(cleared.bodiesCleared).toBe(3);
    expect(store.getSessionTurns("s-gz")[3].rawRequestBody).toBe(bigBody);
    expect(store.getSessionTurns("s-gz")[0].rawRequestBody).toBe("");

    // Prune sessions older than future cutoff
    const pruned = store.pruneSessionsOlderThan(Date.now() + 60_000);
    expect(pruned.sessionsDeleted).toBe(1);
    expect(pruned.turnsDeleted).toBe(4);
    store.close();
  });

  it("enforces maxRequestBytes (413) and supports --no-store-body with live in-memory diffing", async () => {
    let call = 0;
    const upstream = await startMockUpstream((_req, res) => {
      call++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          usage: {
            input_tokens: call === 1 ? 5000 : 5000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 20,
          },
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
      noStoreBody: true,
      maxRequestBytes: 2048,
      defaultSessionId: "s-nostore",
      upstreamAnthropic: upstream.url,
    });
    cleanups.push(() => proxy.close());

    // Oversized body gets 413 cleanly
    const tooBig = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", system: "x".repeat(3000), messages: [] }),
    });
    expect(tooBig.status).toBe(413);

    // Two normal turns with volatile system prompt still diagnose VOLATILE_SYSTEM while storing empty DB body
    await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        system: "Time: 10:00:00",
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        system: "Time: 10:01:00",
        messages: [{ role: "user", content: "hello" }, { role: "user", content: "next" }],
      }),
    });

    await new Promise((r) => setTimeout(r, 40));
    const turns = store.getSessionTurns("s-nostore");
    expect(turns).toHaveLength(2);
    expect(turns[0].rawRequestBody).toBe("");
    expect(turns[1].rawRequestBody).toBe("");
    expect(turns[1].diagnosis.kind).toBe("VOLATILE_SYSTEM");
    expect(turns[1].diagnosis.jsonPath).toBe("$.system");
  });
});
