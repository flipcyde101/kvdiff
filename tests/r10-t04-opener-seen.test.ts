import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { CacheDiagnosis, TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Neon T04: a request whose first message an earlier, longer request already opened with is no
 * first turn, even when nothing makes it look like a compaction: it has no reliable comparison and
 * an unknown loss, never a measured $0 FIRST_TURN. A genuinely new opener keeps its measured $0.
 */

const stores: KvStore[] = [];
afterEach(() => {
  while (stores.length) stores.pop()!.close();
});

const usage: TokenUsage = { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 2_000, outputTokens: 5, totalPromptTokens: 2_100 };
let clock = 1_767_700_000_000;
const fp = (body: unknown) => extractConversationFingerprint("anthropic", Buffer.from(JSON.stringify(body), "utf8"));
const body = (system: string, messages: Array<{ role: string; content: string }>) => ({ model: "claude-sonnet-4-5", max_tokens: 8, system, messages });

function record(store: KvStore, b: unknown): TurnRecord {
  clock += 15_000;
  const at = clock;
  const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
    prev
      ? { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "hit", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0, prevTurnIndex: prev.turnIndex }
      : { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "Initial turn: warming the prompt cache prefix.", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0 };
  return store.recordTurnAtomic("s", "anthropic", fp(b), (prev, turnIndex): NewTurn => ({
    sessionId: "s", turnIndex, timestampMs: at + 200, requestStartedMs: at, provider: "anthropic", endpoint: "/v1/messages",
    model: "claude-sonnet-4-5", statusCode: 200, latencyMs: 200, healed: false, healChanges: [], usage,
    diagnosis: diagnose(prev),
    rawRequestBody: JSON.stringify(b),
  }), { requestStartedMs: at, diagnose });
}
function newStore(): KvStore {
  const store = new KvStore(":memory:");
  stores.push(store);
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}
const u1 = { role: "user", content: "Fix the flaky upload test." };
const a1 = { role: "assistant", content: "Looking." };
const u2 = { role: "user", content: "And the retry." };
const a2 = { role: "assistant", content: "Done." };
const expectUnmeasured = (t: TurnRecord) => {
  expect(t.diagnosis.kind).toBe("FIRST_TURN");
  expect(t.diagnosis.baselineUnreliable).toBe(true);
  expect(t.diagnosis.wastedUsd).toBeNull();
  expect(t.diagnosis.summary).toMatch(/opened with this request's first message/);
};

describe("T04: a one-message request whose opener an earlier, longer turn sent is not a measured first turn", () => {
  it("after a two-message turn", () => {
    const store = newStore();
    record(store, body("S", [u1, a1]));
    expectUnmeasured(record(store, body("S", [u1])));
  });

  it("after a longer turn under another system prompt", () => {
    const store = newStore();
    record(store, body("S1", [u1, a1, u2, a2]));
    expectUnmeasured(record(store, body("S2", [u1])));
  });

  it("after a longer turn with an unrelated one-message turn in between", () => {
    const store = newStore();
    record(store, body("S", [u1, a1, u2, a2]));
    record(store, body("S", [{ role: "user", content: "Something else entirely." }]));
    expectUnmeasured(record(store, body("S", [u1])));
  });

  it("control: a new opener is still a first turn with a measured $0", () => {
    const store = newStore();
    record(store, body("S", [u1, a1]));
    const t = record(store, body("S", [{ role: "user", content: "A new task." }]));
    expect(t.diagnosis.kind).toBe("FIRST_TURN");
    expect(t.diagnosis.baselineUnreliable).toBeUndefined();
    expect(t.diagnosis.wastedUsd).toBe(0);
  });

  it("control: a continuation of an earlier one-message turn is compared with it", () => {
    const store = newStore();
    const first = record(store, body("S", [u1]));
    const t = record(store, body("S", [u1, a1, u2]));
    expect(t.diagnosis.prevTurnIndex).toBe(first.turnIndex);
  });
});
