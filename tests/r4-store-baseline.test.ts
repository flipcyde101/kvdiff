import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Fourth review, D01/R03/H4/R10/M6: the store's baseline selection. A compaction comparison is
 * provisional (used only when the compaction is confirmed), a shorter proven ancestor does not hide
 * the compaction's predecessor, and the ancestor search does not stop before the best comparison.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

let clock = 1_766_000_000_000;
function record(
  store: KvStore,
  provider: ProviderKind,
  model: string,
  body: unknown,
  usage: TokenUsage,
  endpoint: string,
  opts: { startedAt?: number } = {}
): TurnRecord {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const fp = extractConversationFingerprint(provider, raw);
  clock += 15_000;
  const at = opts.startedAt ?? clock;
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
      diagnosis: diagnoseCacheBreak({
        provider,
        prevTurn: prev,
        currBody: raw,
        currModel: model,
        currTimestampMs: at + 200,
        currRequestStartMs: at,
        currUsage: usage,
      }),
      rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: at }
  );
}

function newStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}

const claude = "claude-sonnet-4-5";
const system = [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } }];
const ctools = [{ name: "Bash", description: "Run a shell command.", input_schema: { type: "object" } }];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the flaky login test." : `Step ${i}: ran it.` }));

describe("D01: an independent single-message conversation after a long one is a fresh conversation", () => {
  it("no fabricated actionable miss or lost dollars", () => {
    const store = newStore();
    record(store, "anthropic", claude, { model: claude, system, tools: ctools, messages: history(19) }, {
      inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 59_900, outputTokens: 50, totalPromptTokens: 60_000,
    }, "/v1/messages");
    record(store, "anthropic", claude, { model: claude, system, tools: ctools, messages: history(21) }, {
      inputTokens: 100, cacheReadTokens: 59_900, cacheWriteTokens: 6_000, outputTokens: 50, totalPromptTokens: 66_000,
    }, "/v1/messages");
    const t3 = record(store, "anthropic", claude, { model: claude, system, tools: ctools, messages: [{ role: "user", content: "Write a CSV parser in Rust." }] }, {
      inputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000,
    }, "/v1/messages");
    expect(t3.diagnosis.kind).toBe("FIRST_TURN");
    expect(t3.diagnosis.wastedTokens).toBe(0);
    const s = store.getSessionSummary("s")!;
    expect(s.breakCount).toBe(0);
    expect(s.totalWastedTokens).toBe(0);
  });
});

describe("R03: a shorter proven ancestor does not hide the compaction's predecessor", () => {
  const model = "gpt-5.4";
  const instructions = "You are Codex, a coding agent running in a terminal.";
  const tools = [{ type: "function", name: "shell", parameters: { type: "object" } }];
  const env = { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd=/repo</environment_context>" }] };
  const task = { type: "message", role: "user", content: [{ type: "input_text", text: "Port the parser to streaming." }] };
  const work: unknown[] = [];
  for (let i = 0; i < 15; i++) {
    work.push({ type: "function_call", name: "shell", call_id: `c${i}`, arguments: `{"cmd":"rg parse ${i}"}` });
    work.push({ type: "function_call_output", call_id: `c${i}`, output: `src/parse.ts:${i}: fn parse()` });
  }
  const summary = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "Another language model started to solve this problem and produced a summary of its thinking process: tokenizer done." }],
  };

  it("Codex [environment] -> long history -> [environment, summary]: a summary behind a kept item is no compaction (R02, round 6), so the proven ancestor stays", () => {
    const store = newStore();
    const t1 = record(store, "openai", model, { model, instructions, tools, input: [env] }, {
      inputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100, totalPromptTokens: 2_000,
    }, "/v1/responses");
    const t2 = record(store, "openai", model, { model, instructions, tools, input: [env, task, ...work] }, {
      inputTokens: 1_000, cacheReadTokens: 60_000, cacheWriteTokens: 0, outputTokens: 300, totalPromptTokens: 61_000,
    }, "/v1/responses");
    const t3 = record(store, "openai", model, { model, instructions, tools, input: [env, summary] }, {
      inputTokens: 300, cacheReadTokens: 2_048, cacheWriteTokens: 0, outputTokens: 200, totalPromptTokens: 2_348,
    }, "/v1/responses");
    expect(t2.turnIndex).toBeGreaterThan(t1.turnIndex);
    expect(t3.diagnosis.prevTurnIndex).toBe(t1.turnIndex);
    expect(t3.diagnosis.kind).not.toBe("COMPACTED");
  });

  it("without compaction evidence the proven ancestor stays the comparison", () => {
    const store = newStore();
    const t1 = record(store, "openai", model, { model, instructions, tools, input: [env] }, {
      inputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100, totalPromptTokens: 2_000,
    }, "/v1/responses");
    record(store, "openai", model, { model, instructions, tools, input: [env, task, ...work] }, {
      inputTokens: 1_000, cacheReadTokens: 60_000, cacheWriteTokens: 0, outputTokens: 300, totalPromptTokens: 61_000,
    }, "/v1/responses");
    const other = { type: "message", role: "user", content: [{ type: "input_text", text: "Explain the README." }] };
    const t3 = record(store, "openai", model, { model, instructions, tools, input: [env, other] }, {
      inputTokens: 300, cacheReadTokens: 1_920, cacheWriteTokens: 0, outputTokens: 200, totalPromptTokens: 2_220,
    }, "/v1/responses");
    expect(t3.diagnosis.prevTurnIndex).toBe(t1.turnIndex);
    expect(t3.diagnosis.kind).not.toBe("COMPACTED");
    expect(t3.diagnosis.baselineInferred).toBeUndefined();
  });
});

describe("R10/M6: the ancestor search returns the best supported comparison", () => {
  const u = (t: string) => ({ role: "user", content: t });
  const a = (t: string) => ({ role: "assistant", content: t });
  const usage = { inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 100, outputTokens: 50, totalPromptTokens: 2_200 };
  /** A stored turn without running a baseline search (fast fixture rows). */
  function put(store: KvStore, messages: unknown[], startedAt: number): TurnRecord {
    const body = JSON.stringify({ model: claude, system: "sys", messages });
    return store.recordTurn({
      sessionId: "s",
      turnIndex: store.getNextTurnIndex("s"),
      timestampMs: startedAt + 100,
      requestStartedMs: startedAt,
      provider: "anthropic",
      endpoint: "/v1/messages",
      model: claude,
      statusCode: 200,
      latencyMs: 100,
      healed: false,
      healChanges: [],
      usage,
      diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.9 },
      rawRequestBody: body,
    });
  }
  const fpOf = (messages: unknown[]) =>
    extractConversationFingerprint("anthropic", Buffer.from(JSON.stringify({ model: claude, system: "sys", messages }), "utf8"));
  const target = [u("U"), a("A"), u("B"), a("C")];

  it("a stronger ancestor on page two behind a weaker ancestor and a closer sibling on page one", () => {
    const store = newStore();
    const strong = put(store, [u("U"), a("A"), u("B")], 1_000);
    put(store, [u("U")], 2_000);
    for (let i = 0; i < 62; i++) put(store, [u("U"), a(`helper ${i}`)], 3_000 + i);
    put(store, [u("U"), a("A"), u("X")], 5_000);
    const found = store.findBaselineTurn("s", "anthropic", fpOf(target), { startedAtMs: 9_000 });
    expect(found?.id).toBe(strong.id);
    expect(found?.baselineRelation).toBe("ancestor");
  });

  it("two ancestors with the same request start: the longer one, not the later recording", () => {
    const store = newStore();
    const longer = put(store, [u("U"), a("A"), u("B")], 1_000);
    put(store, [u("U")], 1_000);
    const found = store.findBaselineTurn("s", "anthropic", fpOf(target), { startedAtMs: 9_000 });
    expect(found?.id).toBe(longer.id);
  });

  it("a search that reaches its bound is reported as uncertain, never as a proven best ancestor", () => {
    const store = newStore();
    // The strong ancestor sits beyond the bound; a weak one is seen on the first page.
    put(store, [u("U"), a("A"), u("B")], 1_000);
    for (let i = 0; i < 32 * 64 + 10; i++) put(store, [u("U"), a(`helper ${i}`)], 3_000 + i);
    put(store, [u("U")], 10_000);
    put(store, [u("U"), a("newest helper")], 10_001);
    const sel = store.selectBaseline("s", "anthropic", fpOf(target), { startedAtMs: 1e9 });
    expect(sel.turn?.baselineRelation === "ancestor").toBe(false);
  });
});
