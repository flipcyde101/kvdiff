import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { CacheDiagnosis, TokenUsage, TurnRecord } from "../src/types.js";
import { CC_SUMMARY_OPENING, SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";

/**
 * Seventh review, R04: a confirmed compaction whose summary is followed by another request reports
 * figures that bound its own share from above. The session says how many of its compactions are
 * such bounds, so a total built from them is never shown as exact.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function newStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}

let clock = 1_767_300_000_000;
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

// The demo's shape: a small system prompt and tools, so the reads provably cover them.
const system = "You are an expert TypeScript systems engineer working on the checkout-service monorepo.";
const tools = [{ name: "bash_exec", description: "Execute a shell command in the workspace.", input_schema: { type: "object" } }];
const history = (n: number, topic = "webhook") =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? `Audit checkout ${topic} idempotency.` : `Turn ${i}: inspected the ${topic} handler.` }));
const summary = { role: "user", content: `${CC_SUMMARY_OPENING} a per-event lock key now serializes the webhook deliveries.` };
const next = { role: "user", content: "Add a regression test that replays the same webhook twice in parallel." };
const body = (messages: unknown[]) => ({ model: "claude-sonnet-4-5", max_tokens: 4096, metadata: claudeCodeMetadata(SESSION_A), system, tools, messages });
const warm = (total: number): TokenUsage => ({ inputTokens: 1_200, cacheReadTokens: 0, cacheWriteTokens: total - 1_200, outputTokens: 50, totalPromptTokens: total });
const hit = (total: number): TokenUsage => ({ inputTokens: 100, cacheReadTokens: total - 2_500, cacheWriteTokens: 2_400, outputTokens: 50, totalPromptTokens: total });
const afterCompaction: TokenUsage = { inputTokens: 160, cacheReadTokens: 78_000, cacheWriteTokens: 4_640, outputTokens: 520, totalPromptTokens: 82_800 };

describe("R04: the session counts compactions whose re-cache figure is an upper bound", () => {
  it("a summary followed by the next request is a bound; a summary alone is exact", () => {
    const store = newStore();
    record(store, body(history(1)), warm(80_400));
    record(store, body(history(16)), hit(116_400));
    const c1 = record(store, body([summary, next]), afterCompaction);
    expect(c1.diagnosis.kind).toBe("COMPACTED");
    expect(c1.diagnosis.compaction?.attribution).toBe("upper_bound");
    let s = store.getSessionSummary("s")!;
    expect(s.compactionCount).toBe(1);
    expect(s.compactionRecacheUpperBoundCount).toBe(1);

    // The compacted conversation grows, then compacts again to a summary alone.
    const grown = [summary, next, ...history(14).slice(1)];
    record(store, body(grown), hit(118_000));
    const c2 = record(store, body([{ role: "user", content: `${CC_SUMMARY_OPENING} the regression test passes.` }]), afterCompaction);
    expect(c2.diagnosis.kind).toBe("COMPACTED");
    expect(c2.diagnosis.compaction?.attribution).toBeUndefined();
    s = store.getSessionSummary("s")!;
    expect(s.compactionCount).toBe(2);
    expect(s.compactionRecacheUpperBoundCount).toBe(1);

    // The live aggregate, a fresh aggregation and the session list agree.
    expect(store.listSessions().find((x) => x.id === "s")).toEqual(s);
    expect(store.listSessions().find((x) => x.id === "s")!.compactionRecacheUpperBoundCount).toBe(1);
  });

  it("is 0 on a session without compactions, and on a new session", () => {
    const store = newStore();
    expect(store.createSession({ id: "t", label: "t", healed: false }).compactionRecacheUpperBoundCount).toBe(0);
    record(store, body(history(1)), warm(80_400));
    expect(store.getSessionSummary("s")!.compactionRecacheUpperBoundCount).toBe(0);
  });
});
