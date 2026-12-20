import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { findSectionBreak } from "../src/diff/sections.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Seventh review, N26: the Responses API accepts `input: "hi"` as shorthand for one user message.
 * The conversation fingerprint treats it as `[{ role: "user", content: "hi" }]`, so a later request
 * that sends the history as an array is linked to it as a proven continuation; the section
 * comparison did not, compared a string with an array, and reported the appended history as a
 * rewritten one.
 */

const buf = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8");
const usage = (total: number, read: number): TokenUsage => ({
  inputTokens: total - read, cacheReadTokens: read, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: total,
  usageAvailable: true, reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true }, cacheWriteImplied: true,
});

const T0 = 1_700_000_000_000;
function prevTurn(body: unknown, total: number): TurnRecord {
  return {
    id: 1, sessionId: "s", turnIndex: 1, timestampMs: T0, provider: "openai", endpoint: "/v1/responses", model: "gpt-5.4", statusCode: 200,
    latencyMs: 100, healed: false, healChanges: [], usage: usage(total, 0), costUsd: 0,
    diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
    rawRequestBody: JSON.stringify(body),
  };
}

const first = { model: "gpt-5.4", instructions: "sys", input: "hello world" };
const hello = { role: "user", content: "hello world" };
const reply = { role: "assistant", content: "hi" };
const grown = { model: "gpt-5.4", instructions: "sys", input: [hello, reply] };

describe("N26: a Responses string input is its one user message", () => {
  it("the array form of the same conversation appends to it", () => {
    const found = findSectionBreak("openai", buf(first), buf(grown))!;
    expect(found.section).toBeNull();
    expect(found.appendOnly).toBe(true);
    // The new content starts at the item after the shorthand message.
    expect(found.jsonPath).toBe("$.input[1]");
    expect(found.stablePrefixBytes).toBe(Buffer.byteLength(JSON.stringify("sys")) + Buffer.byteLength(JSON.stringify(hello)));
  });

  it("the reviewer's turns: an expired cache, not a rewritten history", () => {
    const d = diagnoseCacheBreak({
      provider: "openai", prevTurn: prevTurn(first, 2_000), currBody: buf(grown), currModel: "gpt-5.4",
      currTimestampMs: T0 + 10 * 60_000, currUsage: usage(2_050, 0),
    });
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.kind).not.toBe("HISTORY_MUTATED");
  });

  it("within the lifetime the same turns are not a history change either", () => {
    const d = diagnoseCacheBreak({
      provider: "openai", prevTurn: prevTurn(first, 2_000), currBody: buf(grown), currModel: "gpt-5.4",
      currTimestampMs: T0 + 20_000, currUsage: usage(2_050, 0),
    });
    expect(d.kind).not.toBe("HISTORY_MUTATED");
    expect(d.jsonPath).not.toBe("$.input");
  });

  it("the same single message sent as an array and then as a string is unchanged", () => {
    const found = findSectionBreak("openai", buf({ ...first, input: [hello] }), buf(first))!;
    expect(found.section).toBeNull();
    expect(found.appendOnly).toBe(true);
  });

  it("a different first message is still a history change", () => {
    const other = findSectionBreak("openai", buf(first), buf({ ...grown, input: [{ role: "user", content: "hello there" }, reply] }))!;
    expect(other.section).toBe("history");
    expect(other.appendOnly).toBe(false);
    // Another role, or extra fields, is another item.
    expect(findSectionBreak("openai", buf(first), buf({ ...grown, input: [{ role: "assistant", content: "hello world" }] }))!.section).toBe("history");
    expect(findSectionBreak("openai", buf(first), buf({ ...grown, input: [] }))!.section).toBe("history");
    // An array that dropped history is not the string's single message.
    expect(findSectionBreak("openai", buf(grown), buf(first))!.section).toBe("history");
    // A string after another string keeps its own rule (a longer prompt extends a shorter one).
    expect(findSectionBreak("openai", buf(first), buf({ ...first, input: "hello world, again" }))!.appendOnly).toBe(true);
    expect(findSectionBreak("openai", buf(first), buf({ ...first, input: "goodbye" }))!.section).toBe("history");
  });

  it("only the Responses input has the shorthand: a chat or Anthropic request is compared as before", () => {
    const chat = findSectionBreak("openai", buf({ messages: "hello world" }), buf({ messages: [hello, reply] }));
    expect(chat?.appendOnly ?? false).toBe(false);
  });
});

describe("N26: the store links the two forms and the diagnosis agrees", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
  });

  it("string then array: the baseline is the string turn, and the miss is an expiry", () => {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    store.createSession({ id: "s", label: "s", healed: false });
    const record = (body: unknown, at: number, u: TokenUsage): TurnRecord => {
      const raw = buf(body);
      const diagnose = (prev: TurnRecord | null) =>
        diagnoseCacheBreak({ provider: "openai", prevTurn: prev, currBody: raw, currModel: "gpt-5.4", currTimestampMs: at + 200, currRequestStartMs: at, currUsage: u });
      return store.recordTurnAtomic(
        "s", "openai", extractConversationFingerprint("openai", raw),
        (prev, turnIndex) => ({
          sessionId: "s", turnIndex, timestampMs: at + 200, requestStartedMs: at, provider: "openai", endpoint: "/v1/responses", model: "gpt-5.4",
          statusCode: 200, latencyMs: 200, healed: false, healChanges: [], usage: u, diagnosis: diagnose(prev), rawRequestBody: raw.toString("utf8"),
        }),
        { requestStartedMs: at, diagnose }
      );
    };
    record(first, T0, usage(2_000, 0));
    const second = record(grown, T0 + 10 * 60_000, usage(2_050, 0));
    expect(second.diagnosis.prevTurnIndex).toBe(1);
    expect(second.diagnosis.kind).toBe("TTL_EXPIRED");
  });
});
