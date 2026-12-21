import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { compareHistory, encodeHistory, extractConversationFingerprint } from "../src/diff/thread.js";
import type { TurnRecord } from "../src/types.js";

/**
 * Seventh review, N33: for a prompt completion the stored history is "p1:<length>:<hash>". The
 * comparison read the length but reported every ancestor as one unit long, so among several proven
 * ancestors the store could not prefer the longest and took the newest, however short.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const opener = "You are completing a changelog entry. ".repeat(4).slice(0, 140);
const text = (n: number, tail = "x") => (opener + tail.repeat(n)).slice(0, n);

describe("N33: a prompt ancestor is as long as its prompt", () => {
  it("compareHistory reports the prompt's length, shared in full when it is a prefix", () => {
    const stored = encodeHistory({ kind: "prompt", text: text(500) });
    expect(compareHistory(stored, { kind: "prompt", text: text(600) })).toEqual({ ancestor: true, shared: 500, length: 500 });
    expect(compareHistory(stored, { kind: "prompt", text: text(500) })).toEqual({ ancestor: true, shared: 500, length: 500 });
    // Not a prefix: how much is shared is not known from a hash, so nothing is claimed.
    expect(compareHistory(stored, { kind: "prompt", text: text(600, "y") })).toEqual({ ancestor: false, shared: 0, length: 500 });
    expect(compareHistory(stored, { kind: "prompt", text: text(300) })).toEqual({ ancestor: false, shared: 0, length: 500 });
    // A message history is another shape: nothing is proven either way.
    expect(compareHistory(stored, { kind: "messages", prefix: ["0123456789abcdef"] })).toBeNull();
  });

  it("the store picks the longest proven ancestor, not the newest short one", () => {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    store.createSession({ id: "s", label: "s", healed: false });
    const record = (prompt: string, startedAt: number): TurnRecord => {
      const raw = JSON.stringify({ prompt, n_predict: 16 });
      const turnIndex = store.getNextTurnIndex("s");
      return store.recordTurn(
        {
          sessionId: "s", turnIndex, timestampMs: startedAt + 100, requestStartedMs: startedAt, provider: "local-openai", endpoint: "/completion",
          model: "qwen", statusCode: 200, latencyMs: 100, healed: false, healChanges: [],
          usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: 100 },
          costUsd: null,
          diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
          rawRequestBody: raw,
        },
        extractConversationFingerprint("local-openai", Buffer.from(raw, "utf8"))
      );
    };
    const long = record(text(500), 1_000);
    record(text(250), 2_000);
    // The newest candidate shares the opener but went another way: it decides nothing.
    record(text(400, "y"), 3_000);

    const current = Buffer.from(JSON.stringify({ prompt: text(600), n_predict: 16 }), "utf8");
    const sel = store.selectBaseline("s", "local-openai", extractConversationFingerprint("local-openai", current), { startedAtMs: 4_000 });
    expect(sel.turn?.turnIndex).toBe(long.turnIndex);
    expect(sel.turn?.baselineRelation).toBe("ancestor");
  });
});
