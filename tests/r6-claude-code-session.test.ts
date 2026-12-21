import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { anthropicSessionKey, extractConversationFingerprint } from "../src/diff/thread.js";
import type { CacheDiagnosis, TokenUsage, TurnRecord } from "../src/types.js";
import {
  ACCOUNT_UUID,
  CC_SUMMARY_OPENING,
  DEVICE_HASH,
  SESSION_A,
  SESSION_B,
  claudeCodeMetadata,
  claudeCodeUserId,
} from "./helpers/claude-code.js";
import { DEMO_SUMMARY_DETAIL, DEMO_SYSTEM, DEMO_TOOLS } from "./helpers/compaction-sizes.js";

/**
 * Claude Code sends no prompt_cache_key to Anthropic, so after H4 its compactions had no link to
 * their conversation. Its `metadata.user_id` names the session (`..._session_<uuid>`): the session
 * part alone, hashed, is the conversation key (seventh review, H4: with a prompt_cache_key folded
 * in when a client sends one, never replaced by it). The account and device parts are never read,
 * and neither the raw value nor the session id is stored.
 */

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const fp = (body: unknown) => extractConversationFingerprint("anthropic", Buffer.from(JSON.stringify(body), "utf8"));

describe("the Claude Code session key", () => {
  it("is a hash of the session part, prefixed, and never contains the raw parts", () => {
    const key = anthropicSessionKey({ user_id: claudeCodeUserId(SESSION_A) });
    expect(key).toMatch(/^anthropic-session:[0-9a-f]{32}$/);
    expect(key).not.toContain(SESSION_A.replace(/-/g, "").slice(0, 8));
    expect(fp({ metadata: claudeCodeMetadata(SESSION_A), messages: [] }).explicitKey).toBe(key);
  });

  it("depends on the session only: another account or device in the same session gives the same key", () => {
    const a = anthropicSessionKey({ user_id: claudeCodeUserId(SESSION_A) });
    expect(anthropicSessionKey({ user_id: claudeCodeUserId(SESSION_A, "") })).toBe(a);
    expect(anthropicSessionKey({ user_id: claudeCodeUserId(SESSION_A).replace(DEVICE_HASH, "0".repeat(64)) })).toBe(a);
    expect(anthropicSessionKey({ user_id: claudeCodeUserId(SESSION_A.toUpperCase()) })).toBe(a);
    expect(anthropicSessionKey({ user_id: claudeCodeUserId(SESSION_B) })).not.toBe(a);
  });

  it("reads the JSON form of user_id by its session_id only", () => {
    const json = JSON.stringify({ device_id: DEVICE_HASH, account_uuid: ACCOUNT_UUID, session_id: SESSION_A });
    expect(anthropicSessionKey({ user_id: json })).toBe(anthropicSessionKey({ user_id: claudeCodeUserId(SESSION_A) }));
  });

  it("is absent whenever the session part cannot be parsed with certainty", () => {
    const none = [
      undefined,
      null,
      "nope",
      {},
      { user_id: 42 },
      { user_id: "" },
      { user_id: "alice@example.com" },
      { user_id: `user_${DEVICE_HASH}` },
      { user_id: `user_${DEVICE_HASH}_account_${ACCOUNT_UUID}` },
      { user_id: `user_${DEVICE_HASH}_account_${ACCOUNT_UUID}_session_` },
      { user_id: `user_${DEVICE_HASH}_account_${ACCOUNT_UUID}_session_not-a-uuid` },
      { user_id: `user_${DEVICE_HASH}_account_${ACCOUNT_UUID}_session_${SESSION_A}_extra` },
      { user_id: `user_${DEVICE_HASH}_account_${ACCOUNT_UUID}_session_${SESSION_A}_session_${SESSION_B}` },
      { user_id: `user_abc_account_${ACCOUNT_UUID}_session_${SESSION_A}` },
      { user_id: ` ${claudeCodeUserId(SESSION_A)}` },
      { user_id: JSON.stringify({ session_id: "x" }) },
      { user_id: JSON.stringify({ session_id: SESSION_A, extra: { nested: true } }) },
      { user_id: JSON.stringify([SESSION_A]) },
    ];
    for (const metadata of none) expect(anthropicSessionKey(metadata)).toBeNull();
  });

  it("a client prompt_cache_key never replaces the session (H4), and other providers never read metadata", () => {
    // Seventh review, H4: the session stays part of the key, and the client's value is never stored raw (N15).
    const both = fp({ prompt_cache_key: "conv-1", metadata: claudeCodeMetadata(SESSION_A), messages: [] }).explicitKey;
    expect(both).toMatch(/^anthropic-session:[0-9a-f]{32}$/);
    expect(both).not.toBe(fp({ prompt_cache_key: "conv-1", metadata: claudeCodeMetadata(SESSION_B), messages: [] }).explicitKey);
    expect(both).not.toBe(anthropicSessionKey(claudeCodeMetadata(SESSION_A)));
    const openai = extractConversationFingerprint(
      "openai",
      Buffer.from(JSON.stringify({ metadata: claudeCodeMetadata(SESSION_A), messages: [{ role: "user", content: "hi" }] }), "utf8")
    );
    expect(openai.explicitKey).toBeNull();
  });
});

// ---- store linking ------------------------------------------------------------------------------

let clock = 1_767_100_000_000;
function record(store: KvStore, body: unknown, usage: TokenUsage): TurnRecord {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const f = extractConversationFingerprint("anthropic", raw);
  clock += 15_000;
  const at = clock;
  const model = "claude-sonnet-4-5";
  const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
    diagnoseCacheBreak({ provider: "anthropic", prevTurn: prev, currBody: raw, currModel: model, currTimestampMs: at + 200, currRequestStartMs: at, currUsage: usage });
  return store.recordTurnAtomic(
    "s",
    "anthropic",
    f,
    (prev, turnIndex): NewTurn => ({
      sessionId: "s", turnIndex, timestampMs: at + 200, requestStartedMs: at, provider: "anthropic", endpoint: "/v1/messages",
      model, statusCode: 200, latencyMs: 200, healed: false, healChanges: [], usage,
      diagnosis: diagnose(prev), rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: at, diagnose }
  );
}

function newStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}

// The demo's shape: a small system prompt and tools, served from cache in full after the compaction.
// R04: sized like the demo, so the request can hold the 82,800 tokens measured after the compaction.
const system = DEMO_SYSTEM;
const tools = DEMO_TOOLS;
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Audit checkout webhook idempotency." : `Turn ${i}: inspected the handler.` }));
const compacted = [
  { role: "user", content: `${CC_SUMMARY_OPENING} a per-event lock key now serializes the webhook deliveries. ${DEMO_SUMMARY_DETAIL}` },
  { role: "user", content: "Add a regression test that replays the same webhook twice in parallel." },
];
const body = (metadata: unknown, messages: unknown[]) => ({ model: "claude-sonnet-4-5", max_tokens: 4096, metadata, system, tools, messages });
const warm = (total: number): TokenUsage => ({ inputTokens: 1_200, cacheReadTokens: 0, cacheWriteTokens: total - 1_200, outputTokens: 50, totalPromptTokens: total });
const hit = (total: number): TokenUsage => ({ inputTokens: 100, cacheReadTokens: total - 2_500, cacheWriteTokens: 2_400, outputTokens: 50, totalPromptTokens: total });
const afterCompaction: TokenUsage = { inputTokens: 160, cacheReadTokens: 78_000, cacheWriteTokens: 4_640, outputTokens: 520, totalPromptTokens: 82_800 };

describe("Claude Code compactions link within one session only", () => {
  it("same session: the demo-style compaction is a confirmed COMPACTED against its predecessor", () => {
    const store = newStore();
    const meta = claudeCodeMetadata(SESSION_A);
    record(store, body(meta, history(1)), warm(80_400));
    const long = record(store, body(meta, history(16)), hit(116_400));
    const c = record(store, body(meta, compacted), afterCompaction);
    expect(c.diagnosis.kind).toBe("COMPACTED");
    expect(c.diagnosis.prevTurnIndex).toBe(long.turnIndex);
    expect(c.diagnosis.compaction).toMatchObject({ confidence: "confirmed", messagesBefore: 16, messagesAfter: 2 });
    const s = store.getSessionSummary("s")!;
    expect(s.compactionCount).toBe(1);
    expect(s.totalWastedTokens).toBe(0);
  });

  it("two sessions sharing system prompt and tools never link", () => {
    const store = newStore();
    record(store, body(claudeCodeMetadata(SESSION_A), history(1)), warm(80_400));
    record(store, body(claudeCodeMetadata(SESSION_A), history(16)), hit(116_400));
    const other = body(claudeCodeMetadata(SESSION_B), compacted);
    expect(store.selectBaseline("s", "anthropic", fp(other)).compactionCandidate).toBeNull();
    const c = record(store, other, afterCompaction);
    expect(c.diagnosis.kind).not.toBe("COMPACTED");
    expect(c.diagnosis.prevTurnIndex).toBeNull();
    expect(c.diagnosis.wastedTokens).toBe(0);
    expect(store.getSessionSummary("s")!.compactionCount).toBe(0);
  });

  it("an ordinary follow-up in another session is not compared with this session's turn", () => {
    const store = newStore();
    record(store, body(claudeCodeMetadata(SESSION_A), history(1)), warm(80_400));
    const b = record(store, body(claudeCodeMetadata(SESSION_B), history(3)), hit(85_200));
    expect(b.diagnosis.prevTurnIndex).toBeNull();
  });

  it("a user_id without a parsable session gives no key, so no compaction link", () => {
    const store = newStore();
    const meta = { user_id: `user_${DEVICE_HASH}_account_${ACCOUNT_UUID}` };
    expect(fp(body(meta, compacted)).explicitKey).toBeNull();
    record(store, body(meta, history(1)), warm(80_400));
    record(store, body(meta, history(16)), hit(116_400));
    const c = record(store, body(meta, compacted), afterCompaction);
    expect(c.diagnosis.kind).not.toBe("COMPACTED");
    expect(c.diagnosis.prevTurnIndex).toBeNull();
  });
});

// ---- privacy: nothing identifying reaches the database file -------------------------------------

describe("privacy mode keeps the raw user_id and session id out of the database", () => {
  it("links and confirms the compaction from proxy memory, and the db files hold only the hash", async () => {
    const usages = [warm(80_400), hit(116_400), afterCompaction];
    let n = 0;
    const upstream = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const u = usages[Math.min(n++, usages.length - 1)];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: `msg_${n}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", stop_reason: "end_turn",
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: u.inputTokens, cache_read_input_tokens: u.cacheReadTokens, cache_creation_input_tokens: u.cacheWriteTokens, output_tokens: u.outputTokens },
        }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
    const addr = upstream.address();
    if (!addr || typeof addr === "string") throw new Error("bad addr");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kv-cc-session-"));
    const dbPath = path.join(dir, "k.db");
    const store = new KvStore(dbPath);
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({
      store, port: 0, heal: false, noStoreBody: true, defaultSessionId: "s",
      upstreamAnthropic: `http://127.0.0.1:${addr.port}`,
      onTurnRecorded: (t) => recorded.push(t),
    });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await proxy.close();
      store.close();
    };
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    cleanups.push(close);

    const meta = claudeCodeMetadata(SESSION_A);
    for (const messages of [history(1), history(16), compacted]) {
      const want = recorded.length + 1;
      await (
        await fetch(`${proxy.url}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
          body: JSON.stringify(body(meta, messages)),
        })
      ).text();
      for (let i = 0; i < 300 && recorded.length < want; i++) await new Promise((r) => setTimeout(r, 10));
    }
    expect(recorded).toHaveLength(3);
    expect(recorded[2].diagnosis.kind).toBe("COMPACTED");
    expect(recorded[2].diagnosis.prevTurnIndex).toBe(recorded[1].turnIndex);
    await close();

    const bytes = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f)).toString("latin1")).join("\n");
    const key = anthropicSessionKey(meta)!;
    expect(bytes).toContain(key);
    for (const secret of [meta.user_id, SESSION_A, SESSION_A.replace(/-/g, ""), ACCOUNT_UUID, DEVICE_HASH]) {
      expect(bytes.includes(secret)).toBe(false);
      expect(bytes.toLowerCase().includes(secret.toLowerCase())).toBe(false);
    }
  });
});
