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

  it("Codex [environment] -> long history -> [environment, summary] is compared with the long turn", () => {
    const store = newStore();
    record(store, "openai", model, { model, instructions, tools, input: [env] }, {
      inputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100, totalPromptTokens: 2_000,
    }, "/v1/responses");
    const t2 = record(store, "openai", model, { model, instructions, tools, input: [env, task, ...work] }, {
      inputTokens: 1_000, cacheReadTokens: 60_000, cacheWriteTokens: 0, outputTokens: 300, totalPromptTokens: 61_000,
    }, "/v1/responses");
    const t3 = record(store, "openai", model, { model, instructions, tools, input: [env, summary] }, {
      inputTokens: 300, cacheReadTokens: 2_048, cacheWriteTokens: 0, outputTokens: 200, totalPromptTokens: 2_348,
    }, "/v1/responses");
    expect(t3.diagnosis.prevTurnIndex).toBe(t2.turnIndex);
    expect(t3.diagnosis.kind).toBe("COMPACTED");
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
