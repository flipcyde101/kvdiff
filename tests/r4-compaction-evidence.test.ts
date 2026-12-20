import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { detectCompaction } from "../src/diff/compaction.js";
import type { BaselineRelation, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";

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

  it("Codex keeps its <environment_context> item in front of the summary: still confirmed", () => {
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
    expect(shape!.gaps).toEqual([]);
  });
});

describe("R04: an independent prefix loss is never folded into the compaction exemption", () => {
  // Tools and system prompt carry most of the bytes, so the kept prefix is about 94% of the prompt.
  const bigTools = [{ name: "bash_exec", description: "Execute a shell command. " + "x".repeat(15_000), input_schema: { type: "object" } }];

  it("78,000-token stable prefix, 45,000 reads and a 4,800-token summary: loss stays visible", () => {
    const p = prev("anthropic", model, { model, system, tools: bigTools, messages: history(20) }, {
      inputTokens: 100, cacheReadTokens: 120_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 122_000,
    });
    const curr = { model, system, tools: bigTools, messages: [{ role: "user", content: CC_SUMMARY + " " + "y".repeat(600) }] };
    const d = diagnose("anthropic", model, p, curr, {
      inputTokens: 800, cacheReadTokens: 45_000, cacheWriteTokens: 37_000, outputTokens: 50, totalPromptTokens: 82_800,
    });
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction?.evidenceGaps).toContain("prefix_not_served");
    // Ordinary accounting: every uncached token of the shrunken prompt is a counted loss.
    expect(d.wastedTokens).toBe(82_800 - 45_000);
  });

  it("the same compaction with the whole prefix served is confirmed", () => {
    const p = prev("anthropic", model, { model, system, tools: bigTools, messages: history(20) }, {
      inputTokens: 100, cacheReadTokens: 120_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 122_000,
    });
    const curr = { model, system, tools: bigTools, messages: [{ role: "user", content: CC_SUMMARY + " " + "y".repeat(600) }] };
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
