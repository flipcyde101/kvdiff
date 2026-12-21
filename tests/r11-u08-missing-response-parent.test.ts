import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { CacheDiagnosis, TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Neon U08: a Responses continuation names its parent (previous_response_id). When no recorded turn
 * of the session produced that response (it predates kvdiff, failed, or was never recorded), the
 * request continues a conversation kvdiff cannot see: it has no reliable comparison and an unknown
 * loss, never a measured $0 FIRST_TURN warm-up.
 */

const stores: KvStore[] = [];
afterEach(() => {
  while (stores.length) stores.pop()!.close();
});

const usage: TokenUsage = { inputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 100_000 };
let clock = 1_767_700_000_000;

function record(store: KvStore, b: Record<string, unknown>, responseId: string): TurnRecord {
  clock += 15_000;
  const at = clock;
  const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
    prev
      ? { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "hit", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0, prevTurnIndex: prev.turnIndex }
      : { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "Initial turn: warming the prompt cache prefix.", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0 };
  const fp = extractConversationFingerprint("openai", Buffer.from(JSON.stringify(b), "utf8"));
  return store.recordTurnAtomic("s", "openai", fp, (prev, turnIndex): NewTurn => ({
    sessionId: "s", turnIndex, timestampMs: at + 200, requestStartedMs: at, provider: "openai", endpoint: "/v1/responses",
    model: "gpt-5.4", statusCode: 200, latencyMs: 200, healed: false, healChanges: [], usage, responseId,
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

describe("U08: a continuation whose parent was not recorded", () => {
  it("is not compared, with an unknown loss", () => {
    const store = newStore();
    const t = record(store, { model: "gpt-5.4", previous_response_id: "resp_earlier", input: "continue" }, "resp_2");
    expect(t.diagnosis.kind).toBe("FIRST_TURN");
    expect(t.diagnosis.baselineUnreliable).toBe(true);
    expect(t.diagnosis.wastedUsd).toBeNull();
    expect(t.diagnosis.summary).toMatch(/previous_response_id/);
    expect(store.getSessionSummary("s")!.wasteUnknownTurnCount).toBe(1);
  });

  it("control: a continuation of a recorded parent is compared with it, and a request with no parent is a first turn", () => {
    const store = newStore();
    const first = record(store, { model: "gpt-5.4", input: "start" }, "resp_1");
    expect(first.diagnosis.kind).toBe("FIRST_TURN");
    expect(first.diagnosis.baselineUnreliable).toBeUndefined();
    expect(first.diagnosis.wastedUsd).toBe(0);
    const next = record(store, { model: "gpt-5.4", previous_response_id: "resp_1", input: "continue" }, "resp_2");
    expect(next.diagnosis.prevTurnIndex).toBe(first.turnIndex);
  });
});
