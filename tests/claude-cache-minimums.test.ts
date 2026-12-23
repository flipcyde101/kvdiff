import { describe, it, expect } from "vitest";
import { anthropicMinCacheTokens, diagnoseCacheBreak } from "../src/diff/diagnose.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";

// "Cache limitations" table, https://platform.claude.com/docs/en/build-with-claude/prompt-caching,
// read 2026-12-22.
const OFFICIAL: Array<[number, string[]]> = [
  [
    512,
    [
      "claude-fable-5-2",
      "claude-fable-5-1",
      "claude-fable-5",
      "claude-mythos-5-2",
      "claude-mythos-5-1",
      "claude-mythos-5",
      "claude-opus-5-6",
      "claude-opus-5-5",
      "claude-opus-5",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ],
  ],
  [1_024, ["claude-opus-4-8", "claude-opus-4-1-20250805", "claude-sonnet-5", "claude-sonnet-4-6"]],
  [2_048, ["claude-mythos-preview", "claude-opus-4-7"]],
  [4_096, ["claude-opus-4-6", "claude-opus-4-5-20251101", "claude-haiku-4-5-20251001"]],
];

const REPORTED = { prompt: true, cacheRead: true, cacheWrite: true, output: true };

/**
 * An append-only follow-up, 10 minutes later, that read and wrote no cache; its last message has a breakpoint. `cached` is what the
 * earlier request wrote: 0 when it was itself below the minimum. `now` and `before` replace usage
 * fields of the follow-up and of the earlier request.
 */
function missOf(model: string, totalPrompt: number, cached: number, now: Partial<TokenUsage> = {}, before: Partial<TokenUsage> = {}) {
  const opener = { role: "user", content: [{ type: "text", text: "first question", cache_control: { type: "ephemeral" } }] };
  const body = (messages: unknown[]) => ({ model, system: "You are a coding agent.", messages });
  const earlier = totalPrompt - 50;
  const prevTurn: TurnRecord = {
    id: 1,
    sessionId: "s",
    turnIndex: 1,
    timestampMs: 0,
    requestStartedMs: 0,
    provider: "anthropic",
    endpoint: "/v1/messages",
    model,
    statusCode: 200,
    latencyMs: 1,
    healed: false,
    healChanges: [],
    usage: { inputTokens: earlier - cached, cacheReadTokens: 0, cacheWriteTokens: cached, outputTokens: 10, totalPromptTokens: earlier, usageAvailable: true, reported: REPORTED, ...before },
    costUsd: 0,
    diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
    rawRequestBody: JSON.stringify(body([opener])),
    bodyStatus: "stored",
  };
  return diagnoseCacheBreak({
    provider: "anthropic",
    prevTurn,
    currBody: Buffer.from(JSON.stringify(body([opener, { role: "assistant", content: "answer" }, { role: "user", content: [{ type: "text", text: "follow-up", cache_control: { type: "ephemeral" } }] }]))),
    currModel: model,
    currTimestampMs: 600_000,
    currRequestStartMs: 600_000,
    currUsage: { inputTokens: totalPrompt, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: totalPrompt, usageAvailable: true, reported: REPORTED, ...now },
  });
}

describe("Claude minimum cacheable prompt lengths", () => {
  for (const [minimum, models] of OFFICIAL) {
    it.each(models)(`%s needs ${minimum} tokens`, (model) => {
      expect(anthropicMinCacheTokens(model)).toBe(minimum);
      expect(missOf(model, minimum - 1, 0)).toMatchObject({ kind: "PREFIX_TOO_SHORT", wastedTokens: 0, wastedUsd: 0 });
      // At the minimum the earlier request, 50 tokens shorter, still cached nothing: nothing to lose.
      const crossing = missOf(model, minimum, 0);
      expect(crossing).toMatchObject({ kind: "PREFIX_TOO_SHORT", wastedTokens: 0, wastedUsd: 0 });
      expect(crossing.summary).toContain(`previous prompt (${(minimum - 50).toLocaleString("en-US")} tokens)`);
      // Once the earlier request reached the minimum and was cached, the miss is a loss.
      expect(missOf(model, minimum + 50, minimum)).toMatchObject({ kind: "TTL_EXPIRED", wastedTokens: minimum });
    });
  }

  it("counts no loss when the first request to reach the minimum writes the cache", () => {
    const d = missOf("claude-opus-5-6", 512, 0, { inputTokens: 0, cacheWriteTokens: 512 });
    expect(d).toMatchObject({ kind: "PREFIX_TOO_SHORT", wastedTokens: 0, wastedUsd: 0 });
  });

  // An alias hides the model, so 1,024 is a guess; caching less than that proves it wrong.
  it("does not call the earlier prompt too short when the counters contradict the minimum", () => {
    const read = missOf("team-chat", 800, 0, { inputTokens: 0, cacheReadTokens: 512, cacheWriteTokens: 288 });
    expect(read).toMatchObject({ kind: "LOOKBACK_MISS", wastedTokens: 238 });
    // Writes over the minimum too: only the read, shorter than the earlier prompt, disproves it.
    const readOnly = missOf(
      "team-chat", 1_550, 0,
      { inputTokens: 14, cacheReadTokens: 512, cacheWriteTokens: 1_024 },
      { inputTokens: 1_000, totalPromptTokens: 1_000 }
    );
    expect(readOnly).toMatchObject({ kind: "LOOKBACK_MISS", wastedTokens: 488 });
    const write = missOf("team-chat", 800, 0, { inputTokens: 0, cacheWriteTokens: 800 });
    expect(write).toMatchObject({ kind: "LOOKBACK_MISS", wastedTokens: 750 });
  });

  it("still counts no loss when a disproved minimum leaves the earlier prompt under 512 tokens", () => {
    const d = missOf("team-chat", 522, 0, { inputTokens: 10, cacheWriteTokens: 512 }, { inputTokens: 462, totalPromptTokens: 462 });
    expect(d).toMatchObject({ kind: "PREFIX_TOO_SHORT", wastedTokens: 0, wastedUsd: 0 });
    expect(d.summary).toContain("(462 tokens) was below the model's minimum cacheable length (512 tokens)");
  });

  // The 1h count ends at the last 1h breakpoint, which can lie under the minimum when a later one does not.
  it("does not take a short 1h part of a longer write for a lower minimum", () => {
    const d = missOf(
      "claude-opus-4-6", 4_200, 0,
      { inputTokens: 0, cacheWriteTokens: 4_200, cacheWrite1hTokens: 3_000, cacheWrite5mTokens: 1_200 },
      { inputTokens: 3_900, totalPromptTokens: 3_900 }
    );
    expect(d).toMatchObject({ kind: "PREFIX_TOO_SHORT", wastedTokens: 0, wastedUsd: 0 });
    expect(d.summary).toContain("(4,096 tokens)");
  });

  it("does not call the earlier prompt too short when its size was not fully reported", () => {
    const d = missOf("claude-opus-5-6", 512, 0, {}, { reported: { ...REPORTED, prompt: false } });
    expect(d.kind).toBe("LOOKBACK_MISS");
  });

  it("does not say cached tokens were re-read when none were cached", () => {
    expect(missOf("claude-opus-5-6", 511, 0).summary).not.toContain("previously cached");
    expect(missOf("claude-opus-5-6", 512, 0).summary).not.toContain("previously cached");
    expect(missOf("claude-opus-5-6", 562, 512).summary).toContain("Re-read 512 of 512 previously cached tokens");
  });

  it("keeps the earlier value for models the table no longer lists", () => {
    expect(anthropicMinCacheTokens("claude-sonnet-4-5-20250929")).toBe(1_024);
    expect(anthropicMinCacheTokens("claude-sonnet-4-20250514")).toBe(1_024);
    expect(anthropicMinCacheTokens("claude-opus-4-20250514")).toBe(1_024);
    expect(anthropicMinCacheTokens("claude-3-5-haiku-20241022")).toBe(2_048);
  });

  // Bedrock's table, https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html, read
  // 2026-12-22: the same minimums as Anthropic's except for Opus 4.7.
  it("uses Bedrock's own minimum for Opus 4.7", () => {
    for (const id of ["anthropic.claude-opus-4-7", "global.anthropic.claude-opus-4-7", "us.anthropic.claude-opus-4-7"]) {
      expect(anthropicMinCacheTokens(id)).toBe(4_096);
    }
    expect(anthropicMinCacheTokens("anthropic/claude-opus-4-7")).toBe(2_048);
    expect(anthropicMinCacheTokens("anthropic.claude-opus-5-6")).toBe(512);
    expect(anthropicMinCacheTokens("anthropic.claude-haiku-4-5-20251001-v1:0")).toBe(4_096);
  });

  it("reads the dotted version numbers some gateways use", () => {
    expect(anthropicMinCacheTokens("anthropic/claude-sonnet-5.6")).toBe(512);
    expect(anthropicMinCacheTokens("anthropic/claude-haiku-5.5")).toBe(512);
    expect(anthropicMinCacheTokens("anthropic/claude-opus-4.7")).toBe(2_048);
    expect(anthropicMinCacheTokens("anthropic/claude-opus-4.6")).toBe(4_096);
  });

  // A minimum that is too high hides a real loss, so a later 5.x keeps its family's newest value.
  it("expects 512 tokens of later 5.x models", () => {
    for (const id of ["claude-fable-5-3", "claude-mythos-5-3", "claude-opus-5-7", "claude-sonnet-5-7", "claude-sonnet-5-10", "claude-sonnet-5.10", "claude-haiku-5-6"]) {
      expect(anthropicMinCacheTokens(id)).toBe(512);
    }
  });

  it("does not take a date or a longer version number for a listed version", () => {
    expect(anthropicMinCacheTokens("claude-sonnet-5-20261001")).toBe(1_024);
    expect(anthropicMinCacheTokens("claude-sonnet-5@20261001")).toBe(1_024);
    expect(anthropicMinCacheTokens("claude-sonnet-5-1")).toBe(1_024);
    expect(anthropicMinCacheTokens("claude-opus-4-70")).toBe(1_024);
  });

  it("prices the loss of an 800-token miss instead of recording it as free", () => {
    const d = missOf("claude-opus-5-6", 800, 750);
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.wastedTokens).toBe(750);
    // Input 4 minus cache read 0.20, USD per million tokens.
    expect(d.wastedUsd).toBeCloseTo((750 * (4 - 0.2)) / 1e6, 10);
  });
});
