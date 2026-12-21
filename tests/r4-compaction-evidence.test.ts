import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { detectCompaction } from "../src/diff/compaction.js";
import type { BaselineRelation, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";
import { keptPad } from "./helpers/compaction-sizes.js";

/**
 * Fourth review, R02/R04/D07/H4/M12: a compaction is confirmed only on strong structure, partial
 * prefix loss is never folded into the exemption, and a healthy hit never claims a counted miss.
 */

function prev(provider: ProviderKind, model: string, body: unknown, usage: TokenUsage, relation: BaselineRelation = "predecessor"): TurnRecord {
  return {
    id: 1,
    sessionId: "s",
    turnIndex: 3,
    timestampMs: 1_700_000_000_000,
    requestStartedMs: 1_700_000_000_000 - 300,
    provider,
    endpoint: "/v1/x",
    model,
    statusCode: 200,
    latencyMs: 300,
    healed: false,
    healChanges: [],
    usage,
    costUsd: 0.1,
    diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "ok", wastedUsd: 0, cacheHitRate: 0.9 },
    rawRequestBody: JSON.stringify(body),
    baselineRelation: relation,
  };
}

function diagnose(provider: ProviderKind, model: string, p: TurnRecord, curr: unknown, usage: TokenUsage) {
  return diagnoseCacheBreak({
    provider,
    prevTurn: p,
    currBody: Buffer.from(JSON.stringify(curr), "utf8"),
    currModel: model,
    currTimestampMs: p.timestampMs + 20_000,
    currRequestStartMs: p.timestampMs + 19_000,
    currUsage: usage,
  });
}

const model = "claude-sonnet-4-5";
const system = [{ type: "text", text: "You are Claude Code, an interactive CLI coding agent.", cache_control: { type: "ephemeral" } }];
const tools = [{ name: "bash_exec", description: "Execute a shell command.", input_schema: { type: "object", properties: { cmd: { type: "string" } } } }];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: i === 0 ? "Fix the duplicate charge race in the webhook handler." : `Step ${i}: read src/webhooks/stripe.ts and ran the tests again.`,
  }));
const CC_SUMMARY =
  "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: " +
  "a per-event lock now serializes the webhook deliveries.";

describe("R02: a summary request after a rewind is never a confirmed compaction", () => {
  it("rewind from twelve messages to an ordinary 'Write a summary of our conversation' instruction", () => {
    const p = prev("anthropic", model, { model, system, tools, messages: history(12) }, {
      inputTokens: 100, cacheReadTokens: 58_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 60_000,
    });
    const curr = { model, system, tools, messages: [...history(2), { role: "user", content: "Write a summary of our conversation." }] };
    const d = diagnose("anthropic", model, p, curr, {
      inputTokens: 100, cacheReadTokens: 14_000, cacheWriteTokens: 600, outputTokens: 50, totalPromptTokens: 14_700,
    });
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction?.confidence).not.toBe("confirmed");
    expect(d.compaction?.evidenceGaps).toContain("no_summary_marker");
  });

  it("an agent's envelope that appears as a later user turn (after kept dialogue) is not confirmed", () => {
    const p = prev("anthropic", model, { model, system, tools, messages: history(12) }, {
      inputTokens: 100, cacheReadTokens: 58_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 60_000,
    });
    const curr = { model, system, tools, messages: [...history(2), { role: "user", content: CC_SUMMARY }] };
    const d = diagnose("anthropic", model, p, curr, {
      inputTokens: 100, cacheReadTokens: 14_000, cacheWriteTokens: 600, outputTokens: 50, totalPromptTokens: 14_700,
    });
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction?.evidenceGaps).toContain("no_summary_marker");
  });

  it("an imperative summary request opening the conversation is not an agent envelope", () => {
    const shape = detectCompaction(
      "anthropic",
      { model, system, tools, messages: history(12) },
      { model, system, tools, messages: [{ role: "user", content: "Give me a summary of our conversation so far, please." }] }
    );
    expect(shape?.gaps).toContain("no_summary_marker");
  });

  it("a summary behind a kept <environment_context> item is not the first item: advisory (R02, round 6)", () => {
    const env = { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd=/repo</environment_context>" }] };
    const items: unknown[] = [env, { type: "message", role: "user", content: [{ type: "input_text", text: "Port the parser." }] }];
    for (let i = 0; i < 6; i++) items.push({ type: "function_call", name: "shell", call_id: `c${i}`, arguments: `{"cmd":"rg ${i}"}` });
    const summary = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Another language model started to solve this problem and produced a summary of its thinking process: done." }],
    };
    const shape = detectCompaction("openai", { model: "gpt-5.4", input: items }, { model: "gpt-5.4", input: [env, summary] });
    expect(shape).not.toBeNull();
    expect(shape!.keptMessages).toBe(1);
    expect(shape!.gaps).toContain("no_summary_marker");
  });
});

describe("R04: an independent prefix loss is never folded into the compaction exemption", () => {
  // Tools and system prompt carry most of the bytes, so the kept prefix is about 94% of the prompt:
  // its bound lands just under the 78,000 tokens read, and the summary holds the 4,800 uncached (R04).
  const summary = [{ role: "user", content: CC_SUMMARY + " " + "y".repeat(5_200) }];
  const toolsWith = (pad: string) => [{ name: "bash_exec", description: "Execute a shell command. " + pad, input_schema: { type: "object" } }];
  const bigTools = toolsWith(
    keptPad("anthropic", (x) => [{ model, system, tools: toolsWith(x), messages: history(20) }, { model, system, tools: toolsWith(x), messages: summary }], 77_800)
  );

  it("78,000-token stable prefix, 45,000 reads and a 4,800-token summary: not confirmed, and no loss counted", () => {
    // Bytes enough to hold 82,000 kept tokens (a token spans at least one byte).
    const bigTools = [{ name: "bash_exec", description: "Execute a shell command. " + "x".repeat(320_000), input_schema: { type: "object" } }];
    const p = prev("anthropic", model, { model, system, tools: bigTools, messages: history(20) }, {
      inputTokens: 100, cacheReadTokens: 120_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 122_000,
    });
    const curr = { model, system, tools: bigTools, messages: [{ role: "user", content: CC_SUMMARY + " " + "y".repeat(600) }] };
    const d = diagnose("anthropic", model, p, curr, {
      inputTokens: 800, cacheReadTokens: 45_000, cacheWriteTokens: 37_000, outputTokens: 50, totalPromptTokens: 82_800,
    });
    expect(d.kind).not.toBe("COMPACTED");
    // kvdiff counts no miss on a compaction (owner decision, 2026-12-20): the loss is not measured,
    // for the kept part and the summary alike.
    expect(d.kind).toBe("NONE");
    expect(d.compaction).toMatchObject({ confidence: "possible", evidenceGaps: [], prefixService: "unknown" });
    expect(d.wastedTokens).toBe(0);
    expect(d.wastedUsd).toBeNull();
  });

  it("the same compaction with the whole prefix served is confirmed", () => {
    const p = prev("anthropic", model, { model, system, tools: bigTools, messages: history(20) }, {
      inputTokens: 100, cacheReadTokens: 120_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 122_000,
    });
    const curr = { model, system, tools: bigTools, messages: summary };
    const d = diagnose("anthropic", model, p, curr, {
      inputTokens: 800, cacheReadTokens: 78_000, cacheWriteTokens: 4_000, outputTokens: 50, totalPromptTokens: 82_800,
    });
    expect(d.kind).toBe("COMPACTED");
  });
});

describe("D07/H4: a healthy hit never claims a counted miss and keeps the inference flag", () => {
  it("a shrinking history without a marker and full reuse: no 'counted as an ordinary miss'", () => {
    const p = prev("anthropic", model, { model, system, tools, messages: history(12) }, {
      inputTokens: 100, cacheReadTokens: 9_000, cacheWriteTokens: 900, outputTokens: 50, totalPromptTokens: 10_000,
    }, "unproven");
    const d = diagnose("anthropic", model, p, { model, system, tools, messages: [{ role: "user", content: "Write a haiku about caches." }] }, {
      inputTokens: 50, cacheReadTokens: 9_500, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 9_550,
    });
    expect(d.kind).toBe("NONE");
    expect(d.wastedTokens).toBe(0);
    expect(d.compaction?.confidence).toBe("possible");
    expect(d.summary).toMatch(/possibly a context compaction/i);
    expect(d.summary).not.toMatch(/counted as an ordinary miss/i);
    expect(d.baselineInferred).toBe(true);
  });
});

describe("M12: counter provenance on the TTL path", () => {
  const MIN = 60_000;
  const CLAUDE = "claude-sonnet-4-5";
  const body = (extra: boolean) => ({
    model: CLAUDE,
    system: "You are a coding agent.",
    messages: [
      { role: "user", content: [{ type: "text", text: "first question", cache_control: { type: "ephemeral" } }] },
      ...(extra ? [{ role: "assistant", content: "answer" }, { role: "user", content: "follow-up" }] : []),
    ],
  });
  const zero = (reported: TokenUsage["reported"], extra: Partial<TokenUsage> = {}): TokenUsage => ({
    inputTokens: 5_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: 5_000, reported, ...extra,
  });
  const run = (provider: ProviderKind, m: string, p: TurnRecord, curr: unknown) =>
    diagnoseCacheBreak({
      provider,
      prevTurn: p,
      currBody: Buffer.from(JSON.stringify(curr), "utf8"),
      currModel: m,
      currTimestampMs: p.timestampMs + 10 * MIN + 1_000,
      currRequestStartMs: p.timestampMs + 10 * MIN,
      currUsage: { inputTokens: 5_200, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: 5_200, reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true } },
    });

  it("an Anthropic baseline whose provenance says a cache counter was missing is an uncertain expiry", () => {
    const p = prev("anthropic", CLAUDE, body(false), zero({ prompt: true, cacheRead: false, cacheWrite: true, output: true }), "ancestor");
    const d = run("anthropic", CLAUDE, p, body(true));
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.ttlUncertain).toBe(true);
  });

  it("an explicit OpenAI zero write is not described as a missing write count", () => {
    const ob = { model: "gpt-5.4", messages: [{ role: "user", content: "x".repeat(5_000) }] };
    const p = prev("openai", "gpt-5.4", ob, zero({ prompt: true, cacheRead: true, cacheWrite: true, output: true }), "ancestor");
    const d = run("openai", "gpt-5.4", p, { ...ob, messages: [...ob.messages, { role: "assistant", content: "a" }, { role: "user", content: "b" }] });
    expect(d.summary).not.toMatch(/no cache-write count/);
    expect(d.ttlUncertain ?? true).toBe(true);
  });
});
