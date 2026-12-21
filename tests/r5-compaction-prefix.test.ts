import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Fifth review, R04: the kept prefix is estimated from comparable cacheable content (canonical
 * tools, system and history), never from the raw request size, so bytes that do not change the
 * parsed prompt (JSON whitespace, request options) cannot erase an independent prefix loss.
 */

const model = "claude-sonnet-4-5";
const system = [{ type: "text", text: "You are Claude Code, an interactive CLI coding agent.", cache_control: { type: "ephemeral" } }];
const bigTools = [{ name: "bash_exec", description: "Execute a shell command. " + "x".repeat(150_000), input_schema: { type: "object" } }];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `Step ${i}: read src/webhooks/stripe.ts and ran the tests again.` }));
const CC_SUMMARY =
  "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: " +
  "a per-event lock now serializes the webhook deliveries. " + "y".repeat(600);

const prevUsage: TokenUsage = { inputTokens: 100, cacheReadTokens: 120_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 122_000 };
const prev: TurnRecord = {
  id: 1, sessionId: "s", turnIndex: 3, timestampMs: 1_700_000_000_000, requestStartedMs: 1_700_000_000_000 - 300,
  provider: "anthropic", endpoint: "/v1/messages", model, statusCode: 200, latencyMs: 300, healed: false, healChanges: [],
  usage: prevUsage, costUsd: 0.1,
  diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "ok", wastedUsd: 0, cacheHitRate: 0.9 },
  rawRequestBody: JSON.stringify({ model, system, tools: bigTools, messages: history(20) }),
  baselineRelation: "predecessor",
};
const curr = { model, system, tools: bigTools, messages: [{ role: "user", content: CC_SUMMARY }] };
const partial: TokenUsage = { inputTokens: 800, cacheReadTokens: 45_000, cacheWriteTokens: 37_000, outputTokens: 50, totalPromptTokens: 82_800 };

function diagnose(body: string, usage: TokenUsage) {
  return diagnoseCacheBreak({
    provider: "anthropic", prevTurn: prev, currBody: Buffer.from(body, "utf8"), currModel: model,
    currTimestampMs: prev.timestampMs + 20_000, currRequestStartMs: prev.timestampMs + 19_000, currUsage: usage,
  });
}

describe("R04: equivalent parsed prompts get equivalent financial treatment", () => {
  it("40,000 trailing whitespace bytes change nothing: the same unconfirmed compaction, no loss counted", () => {
    const plain = diagnose(JSON.stringify(curr), partial);
    const padded = diagnose(JSON.stringify(curr) + " ".repeat(40_000), partial);
    for (const d of [plain, padded]) {
      expect(d.kind).toBe("NONE");
      expect(d.compaction).toMatchObject({ confidence: "possible", evidenceGaps: [], prefixService: "unknown" });
      expect(d.wastedTokens).toBe(0);
      expect(d.wastedUsd).toBeNull();
    }
    expect(padded.summary).toBe(plain.summary);
  });

  it("request options outside the prompt do not dilute the estimate either", () => {
    const withOptions = { ...curr, max_tokens: 32_000, metadata: { user_id: "u".repeat(40_000) } };
    const d = diagnose(JSON.stringify(withOptions), partial);
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction).toMatchObject({ confidence: "possible", evidenceGaps: [], prefixService: "unknown" });
    expect(d.wastedUsd).toBeNull();
  });
});
