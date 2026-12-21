import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";
import { SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";
import { keptPad, prose } from "./helpers/compaction-sizes.js";

/**
 * R03 (third review): live recording must find a compaction's real predecessor, which has more
 * messages than the compacted request, and must not turn an unrelated conversation into one.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

let clock = 1_766_000_000_000;
function record(store: KvStore, provider: ProviderKind, model: string, body: unknown, usage: TokenUsage, endpoint: string): TurnRecord {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const fp = extractConversationFingerprint(provider, raw);
  clock += 15_000;
  const at = clock;
  // The proxy hands the store its pure diagnosis, which a compaction comparison needs (S02).
  const diagnose = (prev: TurnRecord | null) =>
    diagnoseCacheBreak({
      provider,
      prevTurn: prev,
      currBody: raw,
      currModel: model,
      currTimestampMs: at + 200,
      currRequestStartMs: at,
      currUsage: usage,
    });
  return store.recordTurnAtomic(
    "s",
    provider,
    fp,
    (prev, turnIndex) => ({
      sessionId: "s",
      turnIndex,
      timestampMs: at + 200,
      requestStartedMs: at,
      provider,
      endpoint,
      model,
      statusCode: 200,
      latencyMs: 200,
      healed: false,
      healChanges: [],
      usage,
      diagnosis: diagnose(prev),
      rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: at, diagnose }
  );
}

/**
 * The conversation identity: Claude Code's session, the only link from a rewritten history to its
 * conversation. Seventh review, H4: these fixtures sent prompt_cache_key "conv-1", which routes a
 * cache and links nothing; the Codex fixture below keeps it and is no longer compared.
 */
const KEYED = { metadata: claudeCodeMetadata(SESSION_A) };
const ROUTED = { prompt_cache_key: "conv-1" };

function newStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}

describe("Codex Responses compaction through recordTurnAtomic (1 → 31 → 1 items)", () => {
  const model = "gpt-5.4";
  const instructions = "You are Codex, a coding agent running in a terminal.";
  const tools = [{ type: "function", name: "shell", parameters: { type: "object", properties: { cmd: { type: "string" } } } }];
  const task = { type: "message", role: "user", content: [{ type: "input_text", text: "Port the parser to streaming." }] };
  const work: unknown[] = [];
  for (let i = 0; i < 15; i++) {
    work.push({ type: "function_call", name: "shell", call_id: `c${i}`, arguments: `{"cmd":"rg parse ${i}"}` });
    work.push({ type: "function_call_output", call_id: `c${i}`, output: `src/parse.ts:${i}: fn parse()` });
  }
  const summary = {
    type: "message",
    role: "user",
    content: [
      {
        type: "input_text",
        text:
          "Another language model started to solve this problem and produced a summary of its thinking process: the parser " +
          "was split into a tokenizer and an incremental state machine; chunk-boundary tests are next. " +
          "It also noted that the old buffered parser is still used by the CLI and must keep working until the switch-over.",
      },
    ],
  };

  it("finds the 31-item turn as the possible predecessor; under a prompt_cache_key alone it is a note, not a comparison", () => {
    // Seventh review, H4: this fixture used to be compared with the 31-item turn and confirmed as
    // COMPACTED. Its only link is a prompt_cache_key, which routes a cache and may serve another
    // conversation, so the turn is still found (R03) but nothing is attributed to it.
    const store = newStore();
    record(store, "openai", model, { ...ROUTED, model, instructions, tools, input: [task] }, {
      inputTokens: 3_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100, totalPromptTokens: 3_000,
    }, "/v1/responses");
    const t2 = record(store, "openai", model, { ...ROUTED, model, instructions, tools, input: [task, ...work] }, {
      inputTokens: 1_000, cacheReadTokens: 60_000, cacheWriteTokens: 0, outputTokens: 300, totalPromptTokens: 61_000,
    }, "/v1/responses");
    // The summary is longer than the original task: neither fewer bytes nor a shorter prompt than turn 1.
    const t3 = record(store, "openai", model, { ...ROUTED, model, instructions, tools, input: [summary] }, {
      inputTokens: 2_300, cacheReadTokens: 2_048, cacheWriteTokens: 0, outputTokens: 200, totalPromptTokens: 4_348,
    }, "/v1/responses");
    expect(t3.diagnosis.prevTurnIndex).toBeNull();
    expect(t3.diagnosis.kind).toBe("FIRST_TURN");
    expect(t3.diagnosis.compaction).toMatchObject({
      messagesBefore: 31, messagesAfter: 1, keptMessages: 0, confidence: "possible", evidenceGaps: ["baseline_not_proven"],
      predecessorTurnIndex: t2.turnIndex,
    });
    const s = store.getSessionSummary("s")!;
    expect(s).toMatchObject({ breakCount: 0, compactionCount: 0, totalWastedTokens: 0 });
  });
});

describe("Claude Code /compact through recordTurnAtomic", () => {
  const model = "claude-sonnet-4-5";
  const tools = [{ name: "Bash", description: "Run a shell command.", input_schema: { type: "object", properties: { command: { type: "string" } } } }];
  const history = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: i === 0 ? "Fix the flaky login test." : `Step ${i}: ran the login test suite and read src/auth/session.ts.`,
    }));
  // R04: the summary holds up to 2,000 uncached tokens, and the system prompt the 8,000 read.
  const SUMMARY =
    "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: " +
    `the flake came from a shared session cookie between parallel workers; each worker now gets its own cookie jar. ${prose(2_400)}`;
  const systemWith = (pad: string) => [{ type: "text", text: `You are Claude Code, Anthropic's official CLI for Claude. ${pad}`, cache_control: { type: "ephemeral" } }];
  const system = systemWith(
    keptPad("anthropic", (x) => [
      { model, system: systemWith(x), tools, messages: history(11) },
      { model, system: systemWith(x), tools, messages: [{ role: "user", content: SUMMARY }] },
    ], 7_800)
  );

  function chain(store: KvStore): TurnRecord[] {
    return [
      record(store, "anthropic", model, { ...KEYED, model, system, tools, messages: history(9) }, {
        inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 39_900, outputTokens: 200, totalPromptTokens: 40_000,
      }, "/v1/messages"),
      record(store, "anthropic", model, { ...KEYED, model, system, tools, messages: history(11) }, {
        inputTokens: 100, cacheReadTokens: 39_900, cacheWriteTokens: 1_000, outputTokens: 200, totalPromptTokens: 41_000,
      }, "/v1/messages"),
    ];
  }

  it("a single-message summary that replaced the opener reaches the detector (not a fresh FIRST_TURN)", () => {
    const store = newStore();
    const [, t2] = chain(store);
    const t3 = record(store, "anthropic", model, { ...KEYED, model, system, tools, messages: [{ role: "user", content: SUMMARY }] }, {
      inputTokens: 100, cacheReadTokens: 8_000, cacheWriteTokens: 900, outputTokens: 200, totalPromptTokens: 9_000,
    }, "/v1/messages");
    expect(t3.diagnosis.prevTurnIndex).toBe(t2.turnIndex);
    expect(t3.diagnosis.kind).toBe("COMPACTED");
  });

  it("the summary followed by the next prompt is confirmed", () => {
    const store = newStore();
    const [, t2] = chain(store);
    const t3 = record(store, "anthropic", model, {
      ...KEYED, model, system, tools, messages: [{ role: "user", content: SUMMARY }, { role: "user", content: "now run the whole suite" }],
    }, { inputTokens: 100, cacheReadTokens: 8_000, cacheWriteTokens: 1_900, outputTokens: 200, totalPromptTokens: 10_000 }, "/v1/messages");
    expect(t3.diagnosis.prevTurnIndex).toBe(t2.turnIndex);
    expect(t3.diagnosis.kind).toBe("COMPACTED");
  });

  it("a shorter unrelated task sharing the system prompt is counted as an ordinary miss", () => {
    const store = newStore();
    chain(store);
    const t3 = record(store, "anthropic", model, {
      ...KEYED, model, system, tools, messages: [{ role: "user", content: "What does this regex match?" }, { role: "user", content: "/a+b/" }],
    }, { inputTokens: 100, cacheReadTokens: 8_000, cacheWriteTokens: 300, outputTokens: 50, totalPromptTokens: 8_400 }, "/v1/messages");
    expect(t3.diagnosis.kind).not.toBe("COMPACTED");
    const s = store.getSessionSummary("s")!;
    expect(s.compactionCount).toBe(0);
  });

  it("two interleaved conversations with the same system prompt: no confirmed compaction and no charged miss", () => {
    const store = newStore();
    chain(store);
    // Another conversation with the same system prompt (a second agent window) records after it.
    const other = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `other ${i}` }));
    record(store, "anthropic", model, { ...KEYED, model, system, tools, messages: other }, {
      inputTokens: 100, cacheReadTokens: 30_000, cacheWriteTokens: 900, outputTokens: 50, totalPromptTokens: 31_000,
    }, "/v1/messages");
    const t4 = record(store, "anthropic", model, { ...KEYED, model, system, tools, messages: [{ role: "user", content: SUMMARY }] }, {
      inputTokens: 100, cacheReadTokens: 8_000, cacheWriteTokens: 900, outputTokens: 200, totalPromptTokens: 9_000,
    }, "/v1/messages");
    expect(t4.diagnosis.kind).not.toBe("COMPACTED");
    // Continuity is not proven, so the comparison is not used at all (D01, fourth review): the
    // single-message request is a fresh conversation, never a miss against the other conversation.
    expect(t4.diagnosis.kind).toBe("FIRST_TURN");
    expect(t4.diagnosis.wastedTokens).toBe(0);
  });
});
