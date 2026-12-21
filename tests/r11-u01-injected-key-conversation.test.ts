import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Neon U01 (residual of T02): the key --heal-cache-key injects is removed from a request before its
 * conversation key is computed, never by dropping the key afterwards. A Responses `conversation` is
 * part of that key (T02), so dropping it lost the conversation: two server conversations shared the
 * unkeyed partition, a stateless request was pinned with a conversation's clock, and a conversation's
 * own later turn could not find its ancestor. On the stored path the injected key stayed hashed into
 * the key with the conversation. One identity per server conversation, with or without the flag.
 */

const stops: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (stops.length) await stops.pop()!();
});

const body = (conversation: unknown, clock: string, input: unknown = "continue") => ({
  model: "gpt-5",
  ...(conversation === undefined ? {} : { conversation }),
  instructions: `You are a careful coding agent.\nCurrent time: ${clock}`,
  input,
});
const fp = (b: unknown) => extractConversationFingerprint("openai", Buffer.from(JSON.stringify(b), "utf8"));
const keysOf = (store: KvStore) =>
  ((store as unknown as { db: DatabaseSync }).db.prepare("SELECT explicit_key FROM turns ORDER BY id").all() as Array<{ explicit_key: string | null }>).map(
    (r) => r.explicit_key
  );

async function setup(flags: { healCacheKey: boolean; healTimestamps: boolean }) {
  const seen: Array<Record<string, unknown>> = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: `resp_${seen.length}`, object: "response", status: "completed", model: "gpt-5", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 9_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10 } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const addr = upstream.address();
  if (!addr || typeof addr === "string") throw new Error("bad addr");
  stops.push(() => new Promise<void>((r) => upstream.close(() => r())));
  const store = new KvStore(":memory:");
  stops.push(() => store.close());
  const recorded: TurnRecord[] = [];
  const proxy = await createProxyServer({
    store, port: 0, heal: false, ...flags, defaultSessionId: "s",
    upstreamOpenAi: `http://127.0.0.1:${addr.port}`,
    onTurnRecorded: (t) => recorded.push(t),
  });
  stops.push(() => proxy.close());
  const send = async (b: unknown) => {
    await (await fetch(`${proxy.url}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).text();
    const want = seen.length;
    for (let i = 0; i < 300 && recorded.length < want; i++) await new Promise((r) => setTimeout(r, 10));
  };
  return { seen, recorded, send, store };
}

describe("U01: live recording with --heal-cache-key keeps the server conversation", () => {
  it("one key per conversation, pinned within it, never across two or onto a stateless request", async () => {
    const { seen, recorded, send, store } = await setup({ healCacheKey: true, healTimestamps: true });
    await send(body("conv_A", "09:00"));
    await send(body({ id: "conv_A" }, "10:00"));
    await send(body("conv_B", "11:00"));
    await send(body(undefined, "12:00"));
    // The key was injected on every request.
    expect(seen.every((s) => s.prompt_cache_key === "kvdiff-s")).toBe(true);
    // Within conv_A the second turn is pinned to the first and compared with it.
    expect(seen[1].instructions).toContain("Current time: 09:00");
    expect(recorded[1].diagnosis.prevTurnIndex).toBe(recorded[0].turnIndex);
    // conv_B and the stateless request keep their own clocks and are compared with nothing.
    expect(seen[2].instructions).toContain("Current time: 11:00");
    expect(recorded[2].diagnosis.prevTurnIndex ?? null).toBeNull();
    expect(seen[3].instructions).toContain("Current time: 12:00");
    expect(recorded[3].diagnosis.prevTurnIndex ?? null).toBeNull();
    // Stored keys: the conversation's own key, as without the flag; nothing for the stateless one.
    const convA = fp(body("conv_A", "x")).explicitKey;
    expect(convA).not.toBeNull();
    expect(keysOf(store)).toEqual([convA, convA, fp(body("conv_B", "x")).explicitKey, null]);
  });

  it("control: without --heal-cache-key the same conversations get the same keys", async () => {
    const { store, send } = await setup({ healCacheKey: false, healTimestamps: true });
    await send(body("conv_A", "09:00"));
    await send(body("conv_B", "11:00"));
    await send(body(undefined, "12:00"));
    expect(keysOf(store)).toEqual([fp(body("conv_A", "x")).explicitKey, fp(body("conv_B", "x")).explicitKey, null]);
  });

  it("control: an injected key without a conversation is still never stored", async () => {
    const { store, send, seen } = await setup({ healCacheKey: true, healTimestamps: false });
    await send(body(undefined, "09:00"));
    expect(seen[0].prompt_cache_key).toBe("kvdiff-s");
    expect(keysOf(store)).toEqual([null]);
  });
});

const usage: TokenUsage = { inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 2_100 };
const INJECTED = ["injected stable prompt_cache_key (kvdiff-p)"];

describe("U01: recording and recomputing a stored body carrying the injected key", () => {
  it("recordTurnAtomic with a fingerprint of the healed body keys the conversation only", () => {
    const store = new KvStore(":memory:");
    stops.push(() => store.close());
    store.createSession({ id: "p", label: "p", healed: false });
    const raw = { ...body("conv_A", "09:00"), prompt_cache_key: "kvdiff-p" };
    store.recordTurnAtomic("p", "openai", fp(raw), (_prev, turnIndex): NewTurn => ({
      sessionId: "p", turnIndex, timestampMs: 2_000, requestStartedMs: 1_000, provider: "openai", endpoint: "/v1/responses",
      model: "gpt-5", statusCode: 200, latencyMs: 10, healed: true, healChanges: INJECTED, usage,
      diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0 },
      rawRequestBody: JSON.stringify(raw),
    }));
    expect(keysOf(store)).toEqual([fp(body("conv_A", "x")).explicitKey]);
  });

  function devDb(rows: Array<{ healed: number; changes: string; body: unknown }>): string {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-u01-"));
    stops.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "dev.db");
    new KvStore(path).close();
    const db = new DatabaseSync(path);
    db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
    const insert = db.prepare(`
      INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms,
        healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
        explicit_key, cost_status, generation_status, body_status, fp_version, cost_version)
      VALUES ('p', ?, ?, 'openai', '/v1/responses', 'gpt-5', 200, 10, ?, ?, ?, 0.01, 0.5, 0, 'NONE', ?, ?, NULL, 'priced', 'complete', 'stored', NULL, NULL)`);
    const diag = JSON.stringify({ kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 });
    rows.forEach((r, i) => insert.run(i + 1, (i + 1) * 1_000, r.healed, r.changes, JSON.stringify(usage), diag, JSON.stringify(r.body)));
    db.close();
    return path;
  }
  const rowKeys = (path: string) => {
    const store = new KvStore(path);
    stops.push(() => store.close());
    return keysOf(store);
  };

  it("the recompute pass strips an injected key before keying the conversation, isolates an unknown one", () => {
    const withKey = { ...body("conv_A", "09:00"), prompt_cache_key: "kvdiff-p" };
    const keys = rowKeys(devDb([
      { healed: 1, changes: JSON.stringify(INJECTED), body: withKey },
      { healed: 1, changes: "[]", body: withKey },
      // Control: not healed, so the key is the client's own and keys the conversation with it.
      { healed: 0, changes: "[]", body: withKey },
    ]));
    expect(keys[0]).toBe(fp(body("conv_A", "x")).explicitKey);
    expect(keys[1]).toBe("unproven-key:2");
    expect(keys[2]).toBe(fp(withKey).explicitKey);
    expect(keys[2]).not.toBe(keys[0]);
  });
});
