import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { CacheDiagnosis, TokenUsage, TurnRecord } from "../src/types.js";
import { SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";
import { keptPad, prose } from "./helpers/compaction-sizes.js";

/**
 * Sixth review, S02: the turn builder runs once and receives the final baseline. A provisional
 * compaction comparison is resolved only with the caller's pure diagnosis; without one the store
 * never offers it, so a stateful builder never observes a baseline the store then rejects.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const claude = "claude-sonnet-4-5";
const tools = [{ name: "Bash", description: "Run a shell command.", input_schema: { type: "object" } }];
const history = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `step ${i}` }));
// R04: the summary holds the 2,000 uncached tokens of the compacted turn, and the system prompt the 8,000 read.
const SUMMARY = `This session is being continued from a previous conversation that ran out of context. Summary: lock added. ${prose(2_300)}`;
const systemWith = (pad: string) => [{ type: "text", text: `You are Claude Code. ${pad}`, cache_control: { type: "ephemeral" } }];
const system = systemWith(
  keptPad("anthropic", (x) => [
    { model: claude, system: systemWith(x), tools, messages: history(21) },
    { model: claude, system: systemWith(x), tools, messages: [{ role: "user", content: SUMMARY }] },
  ], 7_800)
);
// Seventh review, H4: the link is Claude Code's session; this fixture sent prompt_cache_key "conv-1", which links nothing.
const body = (messages: unknown[]) => ({ metadata: claudeCodeMetadata(SESSION_A), model: claude, system, tools, messages });

let clock = 1_768_000_000_000;
function record(store: KvStore, b: unknown, usage: TokenUsage, judge: boolean, seen: Array<number | null> = []): TurnRecord {
  const raw = Buffer.from(JSON.stringify(b), "utf8");
  clock += 15_000;
  const at = clock;
  const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
    diagnoseCacheBreak({ provider: "anthropic", prevTurn: prev, currBody: raw, currModel: claude, currTimestampMs: at + 100, currRequestStartMs: at, currUsage: usage });
  return store.recordTurnAtomic(
    "s", "anthropic", extractConversationFingerprint("anthropic", raw),
    (prev, turnIndex) => {
      seen.push(prev ? prev.id : null);
      return {
        sessionId: "s", turnIndex, timestampMs: at + 100, requestStartedMs: at, provider: "anthropic", endpoint: "/v1/messages",
        model: claude, statusCode: 200, latencyMs: 100, healed: false, healChanges: [], usage, diagnosis: diagnose(prev), rawRequestBody: raw.toString("utf8"),
      };
    },
    { requestStartedMs: at, ...(judge ? { diagnose } : {}) }
  );
}

function chain(store: KvStore, judge: boolean): TurnRecord {
  record(store, body(history(19)), { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 59_900, outputTokens: 50, totalPromptTokens: 60_000 }, judge);
  return record(store, body(history(21)), { inputTokens: 100, cacheReadTokens: 59_900, cacheWriteTokens: 6_000, outputTokens: 50, totalPromptTokens: 66_000 }, judge);
}

function newStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}

const opener = { inputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 };
const compacted = { inputTokens: 100, cacheReadTokens: 8_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 10_000 };

describe("S02: the builder sees only the final baseline", () => {
  it("without a pure diagnosis, a rejected candidate is never handed to the builder", () => {
    const store = newStore();
    chain(store, false);
    const seen: Array<number | null> = [];
    const t = record(store, body([{ role: "user", content: "Write a CSV parser in Rust." }]), opener, false, seen);
    expect(seen).toEqual([null]);
    expect(t.diagnosis.kind).toBe("FIRST_TURN");
  });

  it("without a pure diagnosis there is no provisional comparison at all, a genuine compaction included", () => {
    const store = newStore();
    chain(store, false);
    const seen: Array<number | null> = [];
    const t = record(store, body([{ role: "user", content: SUMMARY }]), compacted, false, seen);
    expect(seen).toEqual([null]);
    expect(t.diagnosis.kind).toBe("FIRST_TURN");
  });

  it("with a pure diagnosis: the rejected candidate is not seen, the accepted one is", () => {
    const rejectedStore = newStore();
    chain(rejectedStore, true);
    const rejected: Array<number | null> = [];
    record(rejectedStore, body([{ role: "user", content: "Write a CSV parser in Rust." }]), opener, true, rejected);
    expect(rejected).toEqual([null]);

    const acceptedStore = newStore();
    const long = chain(acceptedStore, true);
    const accepted: Array<number | null> = [];
    const t = record(acceptedStore, body([{ role: "user", content: SUMMARY }]), compacted, true, accepted);
    expect(accepted).toEqual([long.id]);
    expect(t.diagnosis.kind).toBe("COMPACTED");
  });
});
