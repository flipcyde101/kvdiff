import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { detectCompaction } from "../src/diff/compaction.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Sixth review, R04: no byte-share estimate splits a compaction's miss. A compaction is confirmed
 * only when the kept prefix was fully served from cache: the cache reads reach the baseline's cached
 * prefix for the kept part, bounded by the kept part's size (a token spans at least one byte). The
 * eighth review removed the fixed tolerance (R04-A) and counts only the kept part's proven
 * shortfall (B8-01). Then every uncached token is the expected re-cache; otherwise a proven
 * shortfall is a counted miss of at least that much, with a possible-compaction note.
 */

const model = "claude-sonnet-4-5";
const system = [{ type: "text", text: "You are Claude Code, an interactive CLI coding agent.", cache_control: { type: "ephemeral" } }];
const smallTools = [{ name: "bash_exec", description: "Execute a shell command.", input_schema: { type: "object" } }];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `Step ${i}: read src/webhooks/stripe.ts and ran the tests again.` }));
const CC_SUMMARY =
  "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: " +
  "a per-event lock now serializes the webhook deliveries.";

function prevTurn(tools: unknown[], usage: TokenUsage): TurnRecord {
  return {
    id: 1, sessionId: "s", turnIndex: 3, timestampMs: 1_700_000_000_000, requestStartedMs: 1_700_000_000_000 - 300,
    provider: "anthropic", endpoint: "/v1/messages", model, statusCode: 200, latencyMs: 300, healed: false, healChanges: [],
    usage, costUsd: 0.1,
    diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "ok", wastedUsd: 0, cacheHitRate: 0.9 },
    rawRequestBody: JSON.stringify({ model, system, tools, messages: history(20) }),
    baselineRelation: "predecessor",
  };
}

function diagnose(prev: TurnRecord, tools: unknown[], usage: TokenUsage) {
  const body = JSON.stringify({ model, system, tools, messages: [{ role: "user", content: CC_SUMMARY }] });
  return diagnoseCacheBreak({
    provider: "anthropic", prevTurn: prev, currBody: Buffer.from(body, "utf8"), currModel: model,
    currTimestampMs: prev.timestampMs + 20_000, currRequestStartMs: prev.timestampMs + 19_000, currUsage: usage,
  });
}

function shapeOf(tools: unknown[]) {
  return detectCompaction(
    "anthropic",
    { model, system, tools, messages: history(20) },
    { model, system, tools, messages: [{ role: "user", content: CC_SUMMARY }] }
  )!;
}
/** The kept part's token bound: its bytes plus the tool-use framing (eighth review, R06). */
const keptBound = (tools: unknown[]): number => shapeOf(tools).keptTokenBound!;
/** What the summary's bytes can hold; uncached tokens beyond it are the kept part's proven shortfall (B8-01). */
const newBytes = (): number => shapeOf(smallTools).newItemBytes;

const bigPrev: TokenUsage = { inputTokens: 100, cacheReadTokens: 120_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 122_000 };

describe("R04: a partly served kept prefix is an ordinary miss", () => {
  it("80,000 canonical prefix bytes, 30,000 reads of a 50,000-token prompt: no exemption, the loss is counted", () => {
    const tools = [{ name: "bash_exec", description: "x".repeat(80_000), input_schema: { type: "object" } }];
    const d = diagnose(prevTurn(tools, bigPrev), tools, {
      inputTokens: 500, cacheReadTokens: 30_000, cacheWriteTokens: 19_500, outputTokens: 50, totalPromptTokens: 50_000,
    });
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction).toMatchObject({ confidence: "possible", expected: false });
    expect(d.compaction?.evidenceGaps).toContain("prefix_not_served");
    // Only the kept part's shortfall is a loss, and the counts prove at least this much of it (B8-01).
    expect(d.wastedTokens).toBe(50_000 - 30_000 - newBytes());
    expect(d.compaction?.keptShortfallTokens).toBe(d.wastedTokens);
    expect(d.summary).toMatch(/Possible context compaction/);
    expect(d.summary).toMatch(/at least/);
  });

  it("the 37,800-token shortfall stays a counted miss whatever the byte proportions", () => {
    const tools = [{ name: "bash_exec", description: "x".repeat(200_000), input_schema: { type: "object" } }];
    const d = diagnose(prevTurn(tools, bigPrev), tools, {
      inputTokens: 800, cacheReadTokens: 45_000, cacheWriteTokens: 37_000, outputTokens: 50, totalPromptTokens: 82_800,
    });
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction?.evidenceGaps).toEqual(["prefix_not_served"]);
    expect(d.wastedTokens).toBe(37_800 - newBytes());
  });

  it("no tolerance (eighth review, R04-A): reads reaching the bound are served, one token fewer is not", () => {
    const bound = keptBound(smallTools);
    const usage = (read: number): TokenUsage => ({
      inputTokens: 100, cacheReadTokens: read, cacheWriteTokens: 100, outputTokens: 50, totalPromptTokens: read + 200,
    });
    expect(diagnose(prevTurn(smallTools, bigPrev), smallTools, usage(bound)).kind).toBe("COMPACTED");
    const short = diagnose(prevTurn(smallTools, bigPrev), smallTools, usage(bound - 1));
    expect(short.kind).not.toBe("COMPACTED");
    expect(short.compaction?.prefixService).not.toBe("served");
  });

  it("no reads at all is never served", () => {
    const d = diagnose(prevTurn(smallTools, bigPrev), smallTools, {
      inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 5_000, outputTokens: 50, totalPromptTokens: 5_100,
    });
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction?.prefixService).not.toBe("served");
    // 5,100 uncached tokens cannot fit the kept part's bound and the summary's bytes together: the
    // counts contradict a bound, so they prove no shortfall either, and no loss is counted.
    expect(d.wastedUsd).toBeNull();
  });
});

describe("R04: a fully served kept prefix makes every uncached token the expected re-cache", () => {
  it("reads covering the kept part: COMPACTED, all uncached tokens re-cached, no estimated split", () => {
    const bound = keptBound(smallTools);
    const usage: TokenUsage = { inputTokens: 160, cacheReadTokens: bound + 10, cacheWriteTokens: 4_640, outputTokens: 50, totalPromptTokens: bound + 10 + 4_800 };
    const d = diagnose(prevTurn(smallTools, bigPrev), smallTools, usage);
    expect(d.kind).toBe("COMPACTED");
    expect(d.compaction).toMatchObject({ confidence: "confirmed", expected: true, uncachedTokens: 4_800, rewrittenTokens: 4_800 });
    expect(d.compaction?.attribution).toBeUndefined();
    expect(d.compaction?.newContentTokens).toBeUndefined();
    expect(d.wastedTokens).toBe(4_800);
    // claude-sonnet-4-5: 4,640 written at $3.75/M and 160 uncached at $3/M, over the $0.30/M cache read.
    expect(d.compaction!.recacheUsd).toBeCloseTo((4_640 * 3.45 + 160 * 2.7) / 1_000_000, 10);
    expect(d.summary).not.toMatch(/estimated|byte share/);
  });

  it("a baseline that cached less than the kept part bounds what can be served", () => {
    const tools = [{ name: "bash_exec", description: "x".repeat(80_000), input_schema: { type: "object" } }];
    const small: TokenUsage = { inputTokens: 100, cacheReadTokens: 3_000, cacheWriteTokens: 900, outputTokens: 50, totalPromptTokens: 4_000 };
    const d = diagnose(prevTurn(tools, small), tools, {
      inputTokens: 100, cacheReadTokens: 4_000, cacheWriteTokens: 1_000, outputTokens: 50, totalPromptTokens: 5_100,
    });
    expect(d.kind).toBe("COMPACTED");
    expect(d.compaction?.uncachedTokens).toBe(1_100);
  });
});
