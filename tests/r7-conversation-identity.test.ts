import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import {
  anthropicSessionKey,
  extractConversationFingerprint,
  FINGERPRINT_VERSION,
  identifiesConversation,
  promptCacheKeyId,
} from "../src/diff/thread.js";
import type { CacheDiagnosis, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";
import { CC_SUMMARY_OPENING, SESSION_A, SESSION_B, claudeCodeMetadata } from "./helpers/claude-code.js";
import { DEMO_SUMMARY_DETAIL, DEMO_SYSTEM, DEMO_TOOLS } from "./helpers/compaction-sizes.js";

/**
 * Seventh review, H4 and N15.
 *
 * H4: a client `prompt_cache_key` routes a cache; it does not identify a conversation (one key can
 * serve a user's or a tenant's every conversation). Only a recognized conversation identity (Claude
 * Code's session) links a rewritten history to the turn it compacted. Under a routing key, or no
 * key, the newest longer turn with the same system prompt is at most a possible predecessor: the
 * request is not compared with it, nothing is counted, and the turn carries a note. A recognized
 * session is part of the key whatever cache key the client sends, so two sessions never match.
 *
 * N15: the key is stored as a namespaced hash, never the client's raw value.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const fp = (provider: ProviderKind, body: unknown) => extractConversationFingerprint(provider, Buffer.from(JSON.stringify(body), "utf8"));

function newStore(path = ":memory:"): KvStore {
  const store = new KvStore(path);
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      // already closed
    }
  });
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}

let clock = 1_767_200_000_000;
function record(
  store: KvStore,
  provider: ProviderKind,
  model: string,
  body: unknown,
  usage: TokenUsage,
  opts: { storeBody?: boolean; healed?: boolean } = {}
): TurnRecord {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const f = extractConversationFingerprint(provider, raw);
  clock += 15_000;
  const at = clock;
  const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
    diagnoseCacheBreak({ provider, prevTurn: prev, currBody: raw, currModel: model, currTimestampMs: at + 200, currRequestStartMs: at, currUsage: usage });
  return store.recordTurnAtomic(
    "s",
    provider,
    f,
    (prev, turnIndex): NewTurn => ({
      sessionId: "s", turnIndex, timestampMs: at + 200, requestStartedMs: at, provider,
      endpoint: provider === "anthropic" ? "/v1/messages" : "/v1/chat/completions",
      // A healed turn records its changes; the proxy's injection note is what marks the key as kvdiff's.
      model, statusCode: 200, latencyMs: 200, healed: opts.healed === true,
      healChanges: opts.healed === true ? ["injected stable prompt_cache_key (kvdiff-s)"] : [], usage,
      diagnosis: diagnose(prev), rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: at, diagnose, ...(opts.storeBody === false ? { storeBody: false } : {}) }
  );
}

const SECRET_KEY = "alice@corp.example:/src/secret-repo";

describe("N15: the client's prompt_cache_key is kept as a hash only", () => {
  it("the fingerprint key is a namespaced hash of the trimmed value", () => {
    const key = fp("openai", { prompt_cache_key: SECRET_KEY, messages: [{ role: "user", content: "hi" }] }).explicitKey;
    expect(key).toMatch(/^prompt-cache-key:[0-9a-f]{32}$/);
    expect(key).toBe(promptCacheKeyId(SECRET_KEY));
    expect(key).not.toContain("alice");
    expect(fp("openai", { prompt_cache_key: `  ${SECRET_KEY} `, messages: [] }).explicitKey).toBe(key);
    expect(fp("openai", { prompt_cache_key: `${SECRET_KEY}2`, messages: [] }).explicitKey).not.toBe(key);
    expect(fp("gemini", { prompt_cache_key: SECRET_KEY, contents: [] }).explicitKey).toBe(key);
    expect(fp("openai", { prompt_cache_key: "   ", messages: [] }).explicitKey).toBeNull();
  });

  it("a client key shaped like kvdiff's session namespace cannot enter it", () => {
    const forged = `anthropic-session:${"ab".repeat(16)}`;
    for (const provider of ["openai", "anthropic"] as const) {
      const key = fp(provider, { prompt_cache_key: forged, messages: [] }).explicitKey!;
      expect(key).toMatch(/^prompt-cache-key:[0-9a-f]{32}$/);
      expect(key).not.toBe(forged);
      expect(identifiesConversation(key)).toBe(false);
    }
  });

  it("only a recognized session identifies a conversation", () => {
    expect(identifiesConversation(anthropicSessionKey(claudeCodeMetadata(SESSION_A)))).toBe(true);
    expect(identifiesConversation(promptCacheKeyId("conv-1"))).toBe(false);
    expect(identifiesConversation(null)).toBe(false);
    expect(identifiesConversation("conv-1")).toBe(false);
  });

  it("without stored bodies, the database files hold the hash and never the raw key", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-r7-key-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "k.db");
    const store = newStore(path);
    const usage: TokenUsage = { inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 2_100 };
    const chat = (msgs: unknown[]) => ({ model: "gpt-5.4", prompt_cache_key: SECRET_KEY, messages: [{ role: "system", content: "sys" }, ...msgs] });
    const first = record(store, "openai", "gpt-5.4", chat([{ role: "user", content: "one" }]), usage, { storeBody: false });
    const second = record(
      store, "openai", "gpt-5.4",
      chat([{ role: "user", content: "one" }, { role: "assistant", content: "ok" }, { role: "user", content: "two" }]),
      usage, { storeBody: false }
    );
    // The hashed key still partitions ordinary matching.
    expect(second.diagnosis.prevTurnIndex).toBe(first.turnIndex);
    const keys = (store as unknown as { db: DatabaseSync }).db.prepare("SELECT explicit_key FROM turns ORDER BY id").all() as Array<{ explicit_key: string | null }>;
    expect(keys.map((k) => k.explicit_key)).toEqual([promptCacheKeyId(SECRET_KEY), promptCacheKeyId(SECRET_KEY)]);
    store.close();
    const bytes = readdirSync(dir).map((f) => readFileSync(join(dir, f)).toString("latin1")).join("\n");
    expect(bytes).toContain(promptCacheKeyId(SECRET_KEY));
    for (const secret of [SECRET_KEY, "alice@corp.example", "secret-repo"]) expect(bytes.includes(secret)).toBe(false);
  });

  it("the key kvdiff injects for the session is never stored, hashed or not", () => {
    const store = newStore();
    const usage: TokenUsage = { inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 2_100 };
    const chat = (msgs: unknown[]) => ({ model: "gpt-5.4", prompt_cache_key: "kvdiff-s", messages: [{ role: "system", content: "sys" }, ...msgs] });
    const first = record(store, "openai", "gpt-5.4", chat([{ role: "user", content: "one" }]), usage, { healed: true });
    // The pre-heal request (no key) of the next turn finds the healed turn: the injected key is no partition.
    const next = { model: "gpt-5.4", messages: [{ role: "system", content: "sys" }, { role: "user", content: "one" }, { role: "assistant", content: "ok" }, { role: "user", content: "two" }] };
    expect(store.findBaselineTurn("s", "openai", fp("openai", next))?.turnIndex).toBe(first.turnIndex);
    // The healed request's own fingerprint is the caller's to clear (the proxy compares the raw
    // member with the key it injected): the store does not read provenance from the key's spelling
    // (eighth review, B8-03), so with the key left in it partitions apart.
    expect(store.findBaselineTurn("s", "openai", { ...fp("openai", { ...next, prompt_cache_key: "kvdiff-s" }), explicitKey: null })?.turnIndex).toBe(first.turnIndex);
    const keys = (store as unknown as { db: DatabaseSync }).db.prepare("SELECT explicit_key FROM turns").all() as Array<{ explicit_key: string | null }>;
    expect(keys.map((k) => k.explicit_key)).toEqual([null]);
  });
});

// ---- H4 -----------------------------------------------------------------------------------------

const claude = "claude-sonnet-4-5";
// R04: sized like the demo, so the request can hold the 82,800 tokens measured after the compaction.
const ccSystem = DEMO_SYSTEM;
const ccTools = DEMO_TOOLS;
const ccHistory = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Audit checkout webhook idempotency." : `Turn ${i}: inspected the handler.` }));
const ccCompacted = [
  { role: "user", content: `${CC_SUMMARY_OPENING} a per-event lock key now serializes the webhook deliveries. ${DEMO_SUMMARY_DETAIL}` },
  { role: "user", content: "Add a regression test that replays the same webhook twice in parallel." },
];
const ccBody = (extra: Record<string, unknown>, messages: unknown[]) => ({ model: claude, max_tokens: 4096, ...extra, system: ccSystem, tools: ccTools, messages });
const warm = (total: number): TokenUsage => ({ inputTokens: 1_200, cacheReadTokens: 0, cacheWriteTokens: total - 1_200, outputTokens: 50, totalPromptTokens: total });
const hit = (total: number): TokenUsage => ({ inputTokens: 100, cacheReadTokens: total - 2_500, cacheWriteTokens: 2_400, outputTokens: 50, totalPromptTokens: total });
const afterCompaction: TokenUsage = { inputTokens: 160, cacheReadTokens: 78_000, cacheWriteTokens: 4_640, outputTokens: 520, totalPromptTokens: 82_800 };

describe("H4: a recognized session is part of the key whatever cache key the client sends", () => {
  const keyed = (session: string, cacheKey?: string) =>
    fp("anthropic", { ...(cacheKey ? { prompt_cache_key: cacheKey } : {}), metadata: claudeCodeMetadata(session), messages: [] }).explicitKey!;

  it("two sessions with one prompt_cache_key get different keys, both conversation identities", () => {
    const a = keyed(SESSION_A, "conv-1");
    const b = keyed(SESSION_B, "conv-1");
    expect(a).toMatch(/^anthropic-session:[0-9a-f]{32}$/);
    expect(b).toMatch(/^anthropic-session:[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    expect(identifiesConversation(a)).toBe(true);
    expect(keyed(SESSION_A, "conv-1")).toBe(a);
    // The client key still partitions within the session, and the session alone keeps its key.
    expect(keyed(SESSION_A, "conv-2")).not.toBe(a);
    expect(keyed(SESSION_A)).not.toBe(a);
    expect(keyed(SESSION_A)).toBe(anthropicSessionKey(claudeCodeMetadata(SESSION_A)));
  });

  it("two sessions sharing a prompt_cache_key never link, as a comparison or as a note", () => {
    const store = newStore();
    const a = { prompt_cache_key: "conv-1", metadata: claudeCodeMetadata(SESSION_A) };
    const b = { prompt_cache_key: "conv-1", metadata: claudeCodeMetadata(SESSION_B) };
    record(store, "anthropic", claude, ccBody(a, ccHistory(1)), warm(80_400));
    record(store, "anthropic", claude, ccBody(a, ccHistory(16)), hit(116_400));
    const other = ccBody(b, ccCompacted);
    const sel = store.selectBaseline("s", "anthropic", fp("anthropic", other));
    expect(sel.compactionCandidate).toBeNull();
    expect(sel.possiblePredecessor).toBeNull();
    const c = record(store, "anthropic", claude, other, afterCompaction);
    expect(c.diagnosis.kind).not.toBe("COMPACTED");
    expect(c.diagnosis.prevTurnIndex).toBeNull();
    expect(c.diagnosis.wastedTokens).toBe(0);
    expect(c.diagnosis.compaction).toBeUndefined();
    expect(store.getSessionSummary("s")!.compactionCount).toBe(0);
  });

  it("one session and one prompt_cache_key: the compaction still links and confirms", () => {
    const store = newStore();
    const a = { prompt_cache_key: "conv-1", metadata: claudeCodeMetadata(SESSION_A) };
    record(store, "anthropic", claude, ccBody(a, ccHistory(1)), warm(80_400));
    const long = record(store, "anthropic", claude, ccBody(a, ccHistory(16)), hit(116_400));
    const c = record(store, "anthropic", claude, ccBody(a, ccCompacted), afterCompaction);
    expect(c.diagnosis.kind).toBe("COMPACTED");
    expect(c.diagnosis.prevTurnIndex).toBe(long.turnIndex);
  });
});

describe("H4: a shared prompt_cache_key alone links no compaction", () => {
  const gpt = "gpt-5.4";
  const sys = { role: "system", content: "You are Codex, a coding agent. " + "x".repeat(150_000) };
  const chat = (key: string | null, msgs: unknown[]) => ({ model: gpt, ...(key ? { prompt_cache_key: key } : {}), messages: [sys, ...msgs] });
  const history = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests again.` }));
  const summary = { role: "user", content: "Another language model started to solve this problem and produced a summary of its thinking process: done." };
  const longGpt: TokenUsage = { inputTokens: 2_000, cacheReadTokens: 120_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 122_000 };
  const partialGpt: TokenUsage = { inputTokens: 37_800, cacheReadTokens: 45_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 82_800 };
  const servedGpt: TokenUsage = { inputTokens: 300, cacheReadTokens: 82_500, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 82_800 };

  it("an independent conversation under the same key acquires no loss against the other one (Astra's table)", () => {
    const store = newStore();
    const a = record(store, "openai", gpt, chat("conv-1", history(20)), longGpt);
    store.getLiveSessionSummary("s");
    const b = record(store, "openai", gpt, chat("conv-1", [summary]), partialGpt);
    expect(b.diagnosis.prevTurnIndex).toBeNull();
    expect(b.diagnosis.kind).toBe("FIRST_TURN");
    expect(b.diagnosis.wastedTokens).toBe(0);
    // Not compared, so the loss is neither counted nor a measured zero.
    expect(b.diagnosis.wastedUsd).toBeNull();
    expect(b.diagnosis.compaction).toMatchObject({
      confidence: "possible", expected: false, recacheUsd: null, evidenceGaps: ["baseline_not_proven"],
      predecessorTurnIndex: a.turnIndex, messagesBefore: 20, messagesAfter: 1,
    });
    expect(b.diagnosis.compaction?.prefixService).toBeUndefined();
    expect(b.diagnosis.summary).toMatch(new RegExp(`Possibly a context compaction of turn #${a.turnIndex} \\(20 → 1 messages\\)`));
    expect(b.diagnosis.summary).toMatch(/not compared/);
    expect(b.diagnosis.summary).toMatch(/unmeasured/);
    const s = store.getSessionSummary("s")!;
    // The first turn carries 20 messages no earlier turn is a proven parent of: not compared, so its
    // loss is unknown too (eighth review, R10), and no turn has a measured loss.
    expect(s).toMatchObject({ totalWastedTokens: 0, breakCount: 0, compactionCount: 0, knownWastedUsd: null, unpricedWasteTurnCount: 0, wasteUnknownTurnCount: 2 });
    expect(s.totalWastedUsd).toBeNull();
    expect(store.getLiveSessionSummary("s")).toEqual(s);
    expect(store.getSessionTurns("s")[1].diagnosis).toEqual(b.diagnosis);
  });

  it("the selection offers that turn as a possible predecessor only, never as the compaction comparison", () => {
    const store = newStore();
    const a = record(store, "openai", gpt, chat("conv-1", history(20)), longGpt);
    const sel = store.selectBaseline("s", "openai", fp("openai", chat("conv-1", [summary])));
    expect(sel.turn).toBeNull();
    expect(sel.compactionCandidate).toBeNull();
    expect(sel.possiblePredecessor?.turnIndex).toBe(a.turnIndex);
    expect(sel.possiblePredecessor?.baselineRelation).toBe("unproven");
    expect(store.findBaselineTurn("s", "openai", fp("openai", chat("conv-1", [summary])))).toBeNull();
  });

  it("a fully served request under the shared key is never a confirmed compaction of the other conversation", () => {
    const store = newStore();
    record(store, "openai", gpt, chat("conv-1", history(20)), longGpt);
    const b = record(store, "openai", gpt, chat("conv-1", [summary]), servedGpt);
    expect(b.diagnosis.kind).toBe("FIRST_TURN");
    expect(b.diagnosis.prevTurnIndex).toBeNull();
    expect(b.diagnosis.compaction?.confidence).toBe("possible");
    expect(store.getSessionSummary("s")!.compactionCount).toBe(0);
  });

  it("no key at all: the same note, and still no comparison", () => {
    const store = newStore();
    const a = record(store, "openai", gpt, chat(null, history(20)), longGpt);
    const b = record(store, "openai", gpt, chat(null, [summary]), partialGpt);
    expect(b.diagnosis.kind).toBe("FIRST_TURN");
    expect(b.diagnosis.prevTurnIndex).toBeNull();
    expect(b.diagnosis.wastedTokens).toBe(0);
    expect(b.diagnosis.compaction).toMatchObject({ confidence: "possible", evidenceGaps: ["baseline_not_proven"], predecessorTurnIndex: a.turnIndex });
  });

  it("another key: nothing links, not even a note", () => {
    const store = newStore();
    record(store, "openai", gpt, chat("conv-1", history(20)), longGpt);
    const b = record(store, "openai", gpt, chat("conv-2", [summary]), partialGpt);
    expect(b.diagnosis.prevTurnIndex).toBeNull();
    expect(b.diagnosis.wastedTokens).toBe(0);
    expect(b.diagnosis.wastedUsd).toBe(0);
    expect(b.diagnosis.compaction).toBeUndefined();
  });

  it("a short unrelated request under the shared key is a plain first turn: no summary, no note", () => {
    const store = newStore();
    record(store, "openai", gpt, chat("conv-1", history(20)), longGpt);
    const b = record(store, "openai", gpt, chat("conv-1", [{ role: "user", content: "What does this regex match?" }]), partialGpt);
    expect(b.diagnosis.kind).toBe("FIRST_TURN");
    expect(b.diagnosis.wastedUsd).toBe(0);
    expect(b.diagnosis.compaction).toBeUndefined();
    expect(b.diagnosis.summary).not.toMatch(/compaction/i);
  });

  it("the conversation goes on from the noted turn as an ordinary proven ancestor", () => {
    const store = newStore();
    record(store, "openai", gpt, chat("conv-1", history(20)), longGpt);
    const b = record(store, "openai", gpt, chat("conv-1", [summary]), partialGpt);
    const next = record(
      store, "openai", gpt,
      chat("conv-1", [summary, { role: "assistant", content: "Continuing." }, { role: "user", content: "Run the suite." }]),
      { inputTokens: 400, cacheReadTokens: 82_700, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 83_100 }
    );
    expect(next.diagnosis.prevTurnIndex).toBe(b.turnIndex);
    expect(next.diagnosis.kind).toBe("NONE");
    expect(next.diagnosis.compaction).toBeUndefined();
  });
});

// ---- upgrade ------------------------------------------------------------------------------------

describe("upgrade: keys an earlier 0.2 development build stored raw are rehashed", () => {
  it("rows with and without a body end up with hashed keys, and the schema version moves on", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-r7-rehash-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "dev.db");
    new KvStore(path).close();
    const db = new DatabaseSync(path);
    db.prepare("INSERT INTO sessions VALUES ('p', 'dev', NULL, 0, 1)").run();
    const insert = db.prepare(`
      INSERT INTO turns (session_id, turn_index, timestamp_ms, provider, endpoint, model, status_code, latency_ms,
        healed, heal_changes_json, usage_json, cost_usd, cache_hit_rate, wasted_usd, break_kind, diagnosis_json, raw_request_body,
        explicit_key, cost_status, generation_status, body_status, fp_version, cost_version)
      VALUES ('p', ?, ?, 'openai', '/v1/chat/completions', 'gpt-5.4', 200, 10, ?, '[]', ?, 0.01, 0.5, 0, 'NONE', ?, ?, ?, 'priced', 'complete', ?, ?, 1)`);
    const usage = JSON.stringify({ inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 });
    const diag = JSON.stringify({ kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "s", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 });
    const withBody = JSON.stringify({ model: "gpt-5.4", prompt_cache_key: SECRET_KEY, messages: [{ role: "user", content: "hi" }] });
    const sessionKey = anthropicSessionKey(claudeCodeMetadata(SESSION_A))!;
    // 1: body kept, raw key. 2: no body, raw key. 3: no body, a session hash. 4: no body, the injected key.
    insert.run(1, 1_000, 0, usage, diag, withBody, SECRET_KEY, "stored", 3);
    insert.run(2, 2_000, 0, usage, diag, "", SECRET_KEY, "not_stored", 3);
    insert.run(3, 3_000, 0, usage, diag, "", sessionKey, "not_stored", 3);
    insert.run(4, 4_000, 1, usage, diag, "", "kvdiff-p", "not_stored", 3);
    // Every build that injected the key recorded it among the turn's heal changes.
    db.prepare("UPDATE turns SET heal_changes_json = ? WHERE turn_index = 4").run(JSON.stringify(["injected stable prompt_cache_key (kvdiff-p)"]));
    db.exec("PRAGMA user_version = 6;");
    db.close();

    const store = new KvStore(path);
    cleanups.push(() => {
      try {
        store.close();
      } catch {
        // closed below
      }
    });
    const rows = (store as unknown as { db: DatabaseSync }).db
      .prepare("SELECT turn_index, explicit_key, fp_version FROM turns ORDER BY turn_index")
      .all() as Array<{ turn_index: number; explicit_key: string | null; fp_version: number | null }>;
    // Row 3's hash-spelled key cannot show it was hashed (a client may have sent that value raw), and
    // without its body nothing can tell, so it is dropped (eighth review, B8-03, R21).
    expect(sessionKey).toMatch(/^anthropic-session:/);
    expect(rows.map((r) => r.explicit_key)).toEqual([promptCacheKeyId(SECRET_KEY), promptCacheKeyId(SECRET_KEY), null, null]);
    expect(rows.map((r) => r.fp_version)).toEqual([FINGERPRINT_VERSION, 0, 0, 0]);
    const version = (store as unknown as { db: DatabaseSync }).db.prepare("PRAGMA user_version").get() as { user_version: number };
    expect(version.user_version).toBe(12);
    store.close();

    // A second open changes nothing.
    const again = new KvStore(path);
    const after = (again as unknown as { db: DatabaseSync }).db
      .prepare("SELECT explicit_key, fp_version FROM turns ORDER BY turn_index")
      .all() as Array<{ explicit_key: string | null; fp_version: number | null }>;
    again.close();
    expect(after.map((r) => r.explicit_key)).toEqual(rows.map((r) => r.explicit_key));
    expect(after.map((r) => r.fp_version)).toEqual(rows.map((r) => r.fp_version));
  });
});
