import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";

/*
 * Neon round 6 V02: the newest proven ancestor decided the baseline on its own, so a shorter, newer
 * ancestor (a concurrent subagent that shares the opener) beat a longer one, hid a real cache miss
 * and, under --heal-timestamps, pinned the wrong agent's clock. The baseline is now the longest
 * proven ancestor (the newest on a tie). The paged search stops early only when no unread candidate
 * can hold a longer history.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const claude = "claude-sonnet-4-5";
const u = (t: string) => ({ role: "user", content: t });
const a = (t: string) => ({ role: "assistant", content: t });
const usage = (prompt: number, read: number): TokenUsage => ({
  inputTokens: prompt - read, cacheReadTokens: read, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: prompt,
});
const anthropicBody = (messages: unknown[]) => JSON.stringify({ model: claude, system: "sys", messages });
const promptBody = (prompt: string) => JSON.stringify({ model: "local", prompt });

function storeWith(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}

function put(store: KvStore, provider: ProviderKind, endpoint: string, body: string, startedAt: number, u0 = usage(1_000, 900)): TurnRecord {
  return store.recordTurn({
    sessionId: "s", turnIndex: store.getNextTurnIndex("s"), timestampMs: startedAt + 100, requestStartedMs: startedAt,
    provider, endpoint, model: provider === "anthropic" ? claude : "local", statusCode: 200, latencyMs: 100, healed: false, healChanges: [],
    usage: u0,
    diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 },
    rawRequestBody: body,
  });
}

const select = (store: KvStore, provider: ProviderKind, body: string) =>
  store.selectBaseline("s", provider, extractConversationFingerprint(provider, Buffer.from(body, "utf8")), { startedAtMs: 1e12 });

describe("V02: the longest proven ancestor is the baseline", () => {
  it("concurrent subagents sharing an opener: the newer one-message turn does not hide the longer ancestor", () => {
    const store = storeWith();
    const t1 = put(store, "anthropic", "/v1/messages", anthropicBody([u("Fix bug"), a("Step 1"), u("Step 2")]), 1_000, usage(50_000, 49_000));
    put(store, "anthropic", "/v1/messages", anthropicBody([u("Fix bug")]), 2_000, usage(1_000, 0));
    const curr = anthropicBody([u("Fix bug"), a("Step 1"), u("Step 2"), a("Step 3"), u("Step 4")]);
    const sel = select(store, "anthropic", curr);
    expect(sel.turn?.id).toBe(t1.id);
    expect(sel.turn?.baselineRelation).toBe("ancestor");
    expect(sel.searchTruncated).toBe(false);

    // The 49,000-token miss against the real predecessor is visible.
    const d = diagnoseCacheBreak({
      provider: "anthropic", prevTurn: sel.turn, currBody: Buffer.from(curr), currModel: claude,
      currTimestampMs: 3_100, currRequestStartMs: 3_000, currUsage: usage(60_000, 1_000),
    });
    expect(d.kind).not.toBe("NONE");
    expect(d.wastedTokens).toBeGreaterThan(0);
  });

  it("control: the other subagent's next turn still continues its own one-message turn", () => {
    const store = storeWith();
    put(store, "anthropic", "/v1/messages", anthropicBody([u("Fix bug"), a("Step 1"), u("Step 2")]), 1_000);
    const t2 = put(store, "anthropic", "/v1/messages", anthropicBody([u("Fix bug")]), 2_000);
    const sel = select(store, "anthropic", anthropicBody([u("Fix bug"), a("B1"), u("B2")]));
    expect(sel.turn?.id).toBe(t2.id);
    expect(sel.turn?.baselineRelation).toBe("ancestor");
  });

  it("control: equal-length ancestors give the newest", () => {
    const store = storeWith();
    put(store, "anthropic", "/v1/messages", anthropicBody([u("Q"), a("A"), u("R")]), 1_000);
    const newer = put(store, "anthropic", "/v1/messages", anthropicBody([u("Q"), a("A"), u("R")]), 2_000);
    const sel = select(store, "anthropic", anthropicBody([u("Q"), a("A"), u("R"), a("S"), u("T")]));
    expect(sel.turn?.id).toBe(newer.id);
  });

  it("raw-text prompts: a shorter, newer prompt does not beat a longer ancestor", () => {
    const store = storeWith();
    const base = "p".repeat(200);
    const t1 = put(store, "local-openai", "/completion", promptBody(base + "x".repeat(300)), 1_000);
    put(store, "local-openai", "/completion", promptBody(base + "x".repeat(50)), 2_000);
    const sel = select(store, "local-openai", promptBody(base + "x".repeat(400)));
    expect(sel.turn?.id).toBe(t1.id);
    expect(sel.turn?.baselineRelation).toBe("ancestor");
  });

  it("pagination: a newest one-message turn does not end the search before a longer ancestor", () => {
    const store = storeWith();
    // The longer ancestor sits beyond the search bound; 2,048 newer branches share the opener.
    put(store, "anthropic", "/v1/messages", anthropicBody([u("U"), a("A"), u("B")]), 1_000);
    for (let i = 0; i < 2_048; i++) put(store, "anthropic", "/v1/messages", anthropicBody([u("U"), a(`helper ${i}`)]), 2_000 + i);
    put(store, "anthropic", "/v1/messages", anthropicBody([u("U")]), 10_000);
    const sel = select(store, "anthropic", anthropicBody([u("U"), a("A"), u("B"), a("C"), u("D")]));
    // The longer ancestor was not read: no comparison is claimed, never the one-message turn.
    expect(sel.turn).toBeNull();
    expect(sel.searchTruncated).toBe(true);
  });

  it("control: a long session still stops early when no unread turn can be longer", () => {
    const store = storeWith();
    for (let i = 0; i < 2_100; i++) put(store, "anthropic", "/v1/messages", anthropicBody([u("U"), a(`helper ${i}`)]), 1_000 + i);
    const newest = put(store, "anthropic", "/v1/messages", anthropicBody([u("U"), a("A"), u("B")]), 10_000);
    const sel = select(store, "anthropic", anthropicBody([u("U"), a("A"), u("B"), a("C"), u("D")]));
    expect(sel.turn?.id).toBe(newest.id);
    expect(sel.searchTruncated).toBe(false);
  });
});

describe("V02: --heal-timestamps pins the clock of the longest proven ancestor", () => {
  it("agent A's continuation keeps agent A's clock, not the newer subagent's", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: `msg_${seen.length}`, type: "message", role: "assistant", model: claude, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 9_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 } }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const port = (upstream.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({
      store, port: 0, heal: false, healTimestamps: true, defaultSessionId: "s",
      upstreamAnthropic: `http://127.0.0.1:${port}`, onTurnRecorded: (t) => recorded.push(t),
    });
    cleanups.push(() => proxy.close());
    const send = async (clock: string, messages: unknown[]) => {
      const body = { model: claude, max_tokens: 64, system: [{ type: "text", text: `You are a careful coding agent.\nCurrent time: ${clock}` }], messages };
      await (await fetch(`${proxy.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" }, body: JSON.stringify(body) })).text();
      const want = seen.length;
      for (let i = 0; i < 300 && recorded.length < want; i++) await new Promise((r) => setTimeout(r, 10));
    };
    const sys = (i: number) => (seen[i].system as Array<{ text: string }>)[0].text;
    await send("09:00:00", [u("Fix bug"), a("Step 1"), u("Step 2")]);
    await send("10:00:00", [u("Fix bug")]);
    await send("10:05:00", [u("Fix bug"), a("Step 1"), u("Step 2"), a("Step 3"), u("Step 4")]);
    expect(sys(2)).toContain("Current time: 09:00:00");
    expect(recorded[2].diagnosis.prevTurnIndex).toBe(recorded[0].turnIndex);
  });
});
