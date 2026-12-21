import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { detectCompaction } from "../src/diff/compaction.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Astra B10-05: context_changed covers everything rendered in front of the history: tools, the
 * system prompt, and a structured-output schema, legacy functions, web search options, a stored
 * prompt, MCP servers or a context cache. A note for a changed output schema must not say the tools
 * or system prompt changed.
 */

const claude = "claude-sonnet-4-5";
const CC = "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: done.";
const hist = [{ role: "user", content: "Fix login." }, ...Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "assistant" : "user", content: `Step ${i}.` }))];
const tools = [{ name: "bash", description: "Run.", input_schema: { type: "object" } }];
const body = (messages: unknown[], schema: string) => ({ model: claude, system: "You are helpful.", tools, output_config: { format: { type: "json_schema", schema: { title: schema } } }, messages });
const usage = (read: number, total: number): TokenUsage => ({ inputTokens: total - read, cacheReadTokens: read, cacheWriteTokens: 0, outputTokens: 5, totalPromptTokens: total });

describe("B10-05: a changed output schema is described as such", () => {
  it("the note names the context in front of the history, not the tools or system prompt", () => {
    const prev = body(hist, "A");
    const curr = body([{ role: "user", content: CC }], "B");
    expect(detectCompaction("anthropic", prev, curr)?.gaps).toContain("context_changed");
    const p: TurnRecord = {
      id: 1, sessionId: "s", turnIndex: 1, timestampMs: 1_700_000_000_000, provider: "anthropic", endpoint: "/v1/messages", model: claude,
      statusCode: 200, latencyMs: 10, healed: false, healChanges: [], usage: usage(9_000, 10_000), costUsd: 0.01,
      diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "ok", wastedUsd: 0, cacheHitRate: 0.9 },
      rawRequestBody: JSON.stringify(prev), baselineRelation: "predecessor",
    };
    const d = diagnoseCacheBreak({ provider: "anthropic", prevTurn: p, currBody: Buffer.from(JSON.stringify(curr)), currModel: claude, currTimestampMs: p.timestampMs + 10_000, currUsage: usage(100, 2_000) });
    expect(d.summary).not.toMatch(/tools or system prompt changed/);
    expect(d.summary).toMatch(/what renders in front of the history changed too/);
  });
});
