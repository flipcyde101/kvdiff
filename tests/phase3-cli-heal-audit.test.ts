import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, parseDurationMs, buildSessionReport, evaluateCiGates, KVDIFF_VERSION } from "../src/cli.js";
import { healRequestPayload } from "../src/heal/canonicalize.js";
import { auditLocalLogs, formatLogAuditReport } from "../src/audit/logs.js";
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

describe("Phase 3: Agentic CLI, CI Gates, Expanded --heal, and Offline Log Auditor", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("parses new Phase 3 CLI flags, durations, and --version cleanly", () => {
    expect(parseArgs(["--version"]).mode).toBe("version");
    expect(parseArgs(["-v"]).mode).toBe("version");
    expect(parseArgs(["sessions", "--json"]).mode).toBe("sessions");
    expect(parseArgs(["sessions", "--json"]).json).toBe(true);
    expect(parseArgs(["report", "run-abc", "--json"])).toMatchObject({
      mode: "report",
      sessionId: "run-abc",
      json: true,
    });
    expect(parseArgs(["prune", "--older-than", "7d", "--json"])).toMatchObject({
      mode: "prune",
      olderThanMs: 7 * 86_400_000,
      json: true,
    });
    expect(parseArgs(["--fail-on-break", "--min-hit-rate", "85", "--heal-cache-key", "--heal-timestamps", "--no-store-body", "--", "claude"])).toMatchObject({
      mode: "wrap",
      failOnBreak: true,
      minHitRate: 85,
      healCacheKey: true,
      healTimestamps: true,
      noStoreBody: true,
    });
    expect(parseDurationMs("24h")).toBe(24 * 3_600_000);
    expect(() => parseDurationMs("bogus")).toThrow(/Invalid duration/);
    expect(() => parseArgs(["--min-hit-rate", "150", "--", "claude"])).toThrow(/Invalid --min-hit-rate/);
  });

  it("evaluates CI gates and builds structured JSON reports from SQLite", () => {
    const store = new KvStore(":memory:");
    cleanups.push(async () => store.close());
    store.createSession({ id: "ci-1", label: "agent test", healed: false });
    store.recordTurn({
      sessionId: "ci-1",
      turnIndex: 1,
      timestampMs: 1_700_000_000_000,
      provider: "anthropic",
      endpoint: "/v1/messages",
      model: "claude-sonnet-4-5",
      statusCode: 200,
      latencyMs: 100,
      healed: false,
      healChanges: [],
      usage: { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 40_000, outputTokens: 50, totalPromptTokens: 41_000 },
      costUsd: 0.16,
      diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "warm", wastedUsd: 0, cacheHitRate: 0 },
      rawRequestBody: '{"messages":[{"role":"user","content":"a"}]}',
    });
    store.recordTurn({
      sessionId: "ci-1",
      turnIndex: 2,
      timestampMs: 1_700_000_010_000,
      provider: "anthropic",
      endpoint: "/v1/messages",
      model: "claude-sonnet-4-5",
      statusCode: 200,
      latencyMs: 100,
      healed: false,
      healChanges: [],
      usage: { inputTokens: 42_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 42_000 },
      costUsd: 0.13,
      diagnosis: { kind: "VOLATILE_SYSTEM", byteOffset: 20, jsonPath: "$.system", prevSnippet: "10:00", currSnippet: "10:01", summary: "broken", wastedUsd: 0.11, cacheHitRate: 0, wastedTokens: 41_000 },
      rawRequestBody: '{"messages":[{"role":"user","content":"a"}]}',
    });

    const report = buildSessionReport(store, "ci-1")!;
    expect(report.schemaVersion).toBe(2);
    expect(report.breaksByKind.VOLATILE_SYSTEM.count).toBe(1);
    expect(report.turns).toHaveLength(2);
    expect("rawRequestBody" in report.turns[0]).toBe(false);

    const gateBreak = evaluateCiGates(report.session, { failOnBreak: true });
    expect(gateBreak.passed).toBe(false);
    expect(gateBreak.reasons[0]).toContain("cache breaks detected");

    const gateRate = evaluateCiGates(report.session, { failOnBreak: false, minHitRate: 80 });
    expect(gateRate.passed).toBe(false);
    expect(gateRate.reasons[0]).toContain("below --min-hit-rate 80%");
  });

  it("injects prompt_cache_key under --heal-cache-key and pins volatile system timestamps under --heal-timestamps", async () => {
    // 1. OpenAI prompt_cache_key injection (only when absent)
    const oai = Buffer.from(JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "hi" }] }), "utf8");
    const healedKey = healRequestPayload("openai", oai, { sortTools: false, cacheKey: "kvdiff-sess-1" });
    expect(JSON.parse(healedKey.body.toString("utf8")).prompt_cache_key).toBe("kvdiff-sess-1");
    expect(healedKey.changes[0]).toContain("prompt_cache_key");

    const oaiExisting = Buffer.from(
      JSON.stringify({ model: "gpt-5", prompt_cache_key: "caller-key", messages: [] }),
      "utf8"
    );
    const untouchedKey = healRequestPayload("openai", oaiExisting, { sortTools: false, cacheKey: "kvdiff-sess-1" });
    expect(JSON.parse(untouchedKey.body.toString("utf8")).prompt_cache_key).toBe("caller-key");
    expect(untouchedKey.changes).toHaveLength(0);

    // 2. Conservative timestamp pinning: pins timestamp-only drift, leaves real edits untouched
    const baseBody = JSON.stringify({
      model: "claude-sonnet-4-5",
      system: "You are a coding assistant.\nCurrent UTC: 2026-12-17T10:00:00Z",
      messages: [{ role: "user", content: "hi" }],
    });
    const tsChanged = Buffer.from(
      JSON.stringify({
        model: "claude-sonnet-4-5",
        system: "You are a coding assistant.\nCurrent UTC: 2026-12-17T10:05:30Z",
        messages: [{ role: "user", content: "hi" }, { role: "user", content: "next" }],
      }),
      "utf8"
    );
    const pinned = healRequestPayload("anthropic", tsChanged, {
      sortTools: false,
      healTimestamps: true,
      baselineBody: baseBody,
    });
    expect(JSON.parse(pinned.body.toString("utf8")).system).toBe(
      "You are a coding assistant.\nCurrent UTC: 2026-12-17T10:00:00Z"
    );
    expect(pinned.changes).toContain("pinned volatile system timestamp to baseline");

    const realEdit = Buffer.from(
      JSON.stringify({
        model: "claude-sonnet-4-5",
        system: "You are a security auditor.\nCurrent UTC: 2026-12-17T10:05:30Z",
        messages: [{ role: "user", content: "hi" }],
      }),
      "utf8"
    );
    const notPinned = healRequestPayload("anthropic", realEdit, {
      sortTools: false,
      healTimestamps: true,
      baselineBody: baseBody,
    });
    expect(JSON.parse(notPinned.body.toString("utf8")).system).toContain("security auditor");

    // 3. End-to-end proxy test with healTimestamps enabled
    const seenSystems: string[] = [];
    const upstream = await startMockUpstream((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { system: string };
        seenSystems.push(parsed.system);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            usage: { input_tokens: 500, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 0, output_tokens: 20 },
          })
        );
      });
    });
    cleanups.push(() => closeServer(upstream.server));

    const store = new KvStore(":memory:");
    cleanups.push(async () => store.close());
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      healTimestamps: true,
      defaultSessionId: "s-ts",
      upstreamAnthropic: upstream.url,
    });
    cleanups.push(() => proxy.close());

    await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: baseBody,
    });
    await new Promise((r) => setTimeout(r, 30));
    await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: tsChanged,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(seenSystems).toEqual([
      "You are a coding assistant.\nCurrent UTC: 2026-12-17T10:00:00Z",
      "You are a coding assistant.\nCurrent UTC: 2026-12-17T10:00:00Z",
    ]);
  });

  it("audits Claude Code and Codex JSONL logs offline and groups prefix losses by cause", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const claudeDir = join(dir, "claude");
    const codexDir = join(dir, "codex");
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });

    const claudeLines = [
      // Turn 1: 50k prompt warm (1h write)
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-17T10:00:00Z",
        requestId: "r1",
        message: {
          id: "m1",
          model: "claude-sonnet-4-5",
          usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 49_000,
            cache_creation: { ephemeral_1h_input_tokens: 49_000, ephemeral_5m_input_tokens: 0 },
            output_tokens: 100,
          },
        },
      }),
      // Turn 2 (+10s): healthy hit
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-17T10:00:10Z",
        requestId: "r2",
        message: {
          id: "m2",
          model: "claude-sonnet-4-5",
          usage: { input_tokens: 500, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 500, output_tokens: 100 },
        },
      }),
      // Turn 3 (+20s): model switched to Opus -> lost prefix
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-17T10:00:30Z",
        requestId: "r3",
        message: {
          id: "m3",
          model: "claude-opus-4-5",
          usage: { input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 51_000, output_tokens: 100 },
        },
      }),
      // Turn 4 (+2 hours): idle over 1h -> lost prefix
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-17T12:00:30Z",
        requestId: "r4",
        message: {
          id: "m4",
          model: "claude-opus-4-5",
          usage: { input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 52_000, output_tokens: 100 },
        },
      }),
    ].join("\n");
    writeFileSync(join(claudeDir, "session.jsonl"), claudeLines, "utf8");

    const codexLines = [
      // gpt-5.3-codex: $1.75 input, $0.175 cached input, $14 output (OpenAI Standard, 2026-12-20)
      JSON.stringify({ type: "turn_context", timestamp: "2026-12-17T10:00:00Z", payload: { model: "gpt-5.3-codex" } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-17T10:00:05Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 30_000, cached_input_tokens: 28_000, output_tokens: 100 },
            total_token_usage: { input_tokens: 30_000, cached_input_tokens: 28_000, output_tokens: 100, total_tokens: 30_100 },
          },
        },
      }),
      // Rapid same-model miss (+30s)
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-17T10:00:35Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 31_000, cached_input_tokens: 1_000, output_tokens: 100 },
            total_token_usage: { input_tokens: 61_000, cached_input_tokens: 29_000, output_tokens: 200, total_tokens: 61_200 },
          },
        },
      }),
    ].join("\n");
    writeFileSync(join(codexDir, "codex.jsonl"), codexLines, "utf8");

    const report = auditLocalLogs({ claudeDir, codexDir });
    expect(report.sources).toHaveLength(2);

    const claude = report.sources.find((s) => s.source === "claude")!;
    expect(claude.requests).toBe(4);
    expect(claude.followupsChecked).toBe(3);
    expect(claude.lostEvents).toBe(2);
    expect(claude.byCause.MODEL_CHANGED.events).toBe(1);
    expect(claude.byCause.IDLE_OVER_1H.events).toBe(1);
    // Lost prefix = min(previous prompt, current prompt) - cache reads: 51,000 + 52,000.
    expect(claude.byCause.MODEL_CHANGED.lostTokens).toBe(51_000);
    expect(claude.byCause.IDLE_OVER_1H.lostTokens).toBe(52_000);
    expect(claude.lostTokens).toBe(103_000);
    // Total uncached input on those turns, new content included: 52,000 + 53,000.
    expect(claude.lostEventUncachedInputTokens).toBe(105_000);
    expect(claude.worstLosses.map((l) => [l.lostPrefixTokens, l.uncachedTokens])).toEqual([
      [52_000, 53_000],
      [51_000, 52_000],
    ]);
    // Sonnet 4.5 ($3 / $0.30 read / $3.75 5m / $6 1h) and Opus 4.5 ($5 / $0.50 / $6.25 5m)
    expect(claude.estimatedCacheReadCostUsd).toBeCloseTo(0.015, 10);
    expect(claude.estimatedCacheWriteCostUsd).toBeCloseTo(0.939625, 10);
    expect(claude.estimatedUncachedInputCostUsd).toBeCloseTo(0.0145, 10);
    expect(claude.estimatedInputCostUsd).toBeCloseTo(0.969125, 10);
    // 51,000 and 52,000 lost tokens rewritten at $6.25 instead of read at $0.50
    expect(claude.byCause.MODEL_CHANGED.estimatedWastedUsd).toBeCloseTo(0.29325, 10);
    expect(claude.byCause.IDLE_OVER_1H.estimatedWastedUsd).toBeCloseTo(0.299, 10);
    expect(claude.estimatedWastedUsd).toBeCloseTo(0.59225, 10);
    expect(claude.weightedCacheHitRate).toBeCloseTo(50_000 / 206_000, 10);

    const codex = report.sources.find((s) => s.source === "codex")!;
    expect(codex.requests).toBe(2);
    expect(codex.lostEvents).toBe(1);
    expect(codex.byCause.RAPID_SAME_MODEL_MISS.events).toBe(1);
    // 30,000 -> 31,000 prompt with 1,000 cached: min(30,000, 31,000) - 1,000 = 29,000 lost, 30,000 uncached.
    expect(codex.lostTokens).toBe(29_000);
    expect(codex.byCause.RAPID_SAME_MODEL_MISS.lostTokens).toBe(29_000);
    expect(codex.lostEventUncachedInputTokens).toBe(30_000);
    expect(codex.estimatedCacheReadCostUsd).toBeCloseTo(0.005075, 10);
    expect(codex.estimatedUncachedInputCostUsd).toBeCloseTo(0.056, 10);
    expect(codex.estimatedCacheWriteCostUsd).toBe(0);
    // 29,000 x ($1.75 - $0.175) / 1M
    expect(codex.estimatedWastedUsd).toBeCloseTo(0.045675, 10);

    const formatted = formatLogAuditReport(report);
    expect(formatted).toContain("CLAUDE");
    expect(formatted).toContain("CODEX");
    expect(formatted).toContain("RAPID_SAME_MODEL_MISS");
  });

  it("bills every cache-write token when a Claude log reports only one TTL bucket (M11)", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-split-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-17T10:00:00Z",
      requestId: "r1",
      message: {
        id: "m1",
        model: "claude-sonnet-4-5",
        usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 100_000,
          cache_creation: { ephemeral_5m_input_tokens: 20_000 },
          output_tokens: 0,
        },
      },
    });
    writeFileSync(join(dir, "split.jsonl"), line, "utf8");
    const claude = auditLocalLogs({ path: dir }).sources.find((s) => s.source === "claude")!;
    // 20k at $3.75 (5m) + the unreported 80k at $6.00 (1h)
    expect(claude.estimatedCacheWriteCostUsd).toBeCloseTo(0.555, 10);
    expect(claude.cacheWrite5mTokens).toBe(20_000);
    expect(claude.cacheWrite1hTokens).toBe(80_000);
    expect(claude.costUncertainRequests).toBe(1);
  });

  it("runs built dist/cli.js --version, sessions --json, report --json, and prune --json end-to-end", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-cli-p3-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "test.db");

    const store = new KvStore(dbPath);
    store.createSession({ id: "sess-p3", label: "p3 test", healed: false, createdAtMs: 1_000 });
    store.recordTurn({
      sessionId: "sess-p3",
      turnIndex: 1,
      timestampMs: 1_000,
      provider: "openai",
      endpoint: "/v1/responses",
      model: "gpt-5",
      statusCode: 200,
      latencyMs: 50,
      healed: false,
      healChanges: [],
      usage: { inputTokens: 2000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 2000 },
      costUsd: 0.003,
      diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "ok", wastedUsd: 0, cacheHitRate: 0 },
      rawRequestBody: '{"model":"gpt-5","input":"hi"}',
    });
    store.close();

    const cliPath = resolve(process.cwd(), "dist", "cli.js");
    const verOut = execFileSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" }).trim();
    expect(verOut).toBe(`kvdiff v${KVDIFF_VERSION}`);

    const sessJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, "sessions", "--db", dbPath, "--json"], { encoding: "utf8" })
    ) as { sessions: Array<{ id: string }> };
    expect(sessJson.sessions).toHaveLength(1);
    expect(sessJson.sessions[0].id).toBe("sess-p3");

    const repJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, "report", "--db", dbPath, "--json"], { encoding: "utf8" })
    ) as { session: { id: string }; turns: unknown[] };
    expect(repJson.session.id).toBe("sess-p3");
    expect(repJson.turns).toHaveLength(1);

    const pruneJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, "prune", "--older-than", "1d", "--db", dbPath, "--json"], { encoding: "utf8" })
    ) as { sessionsDeleted: number; turnsDeleted: number };
    expect(pruneJson.sessionsDeleted).toBe(1);
    expect(pruneJson.turnsDeleted).toBe(1);
  });
});
