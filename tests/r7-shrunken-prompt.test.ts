import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Seventh review, N07: the tolerated loss is a share of what this request could have read from
 * cache, the smaller of the previous prompt and this one. Scaled by the previous prompt alone, a
 * prompt that shrank from 180,000 to 10,000 tokens was allowed to lose 9,000 of them, so a turn that
 * read 1,500 tokens (15%) was reported as a healthy hit and a changed system prompt went unreported.
 */

const model = "claude-sonnet-4-5";
const tools = [{ name: "bash_exec", description: "Execute a shell command.", input_schema: { type: "object" } }];
const sys = (text: string) => [{ type: "text", text, cache_control: { type: "ephemeral" } }];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `Step ${i}: ran the tests again.` }));

function prevTurn(body: unknown, usage: TokenUsage): TurnRecord {
  return {
    id: 1, sessionId: "s", turnIndex: 3, timestampMs: 1_700_000_000_000, requestStartedMs: 1_700_000_000_000 - 300,
    provider: "anthropic", endpoint: "/v1/messages", model, statusCode: 200, latencyMs: 300, healed: false, healChanges: [],
    usage, costUsd: 0.1,
    diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "ok", wastedUsd: 0, cacheHitRate: 0.9 },
    rawRequestBody: JSON.stringify(body),
  };
}

function diagnose(prev: TurnRecord, body: unknown, usage: TokenUsage) {
  return diagnoseCacheBreak({
    provider: "anthropic", prevTurn: prev, currBody: Buffer.from(JSON.stringify(body), "utf8"), currModel: model,
    currTimestampMs: prev.timestampMs + 20_000, currRequestStartMs: prev.timestampMs + 19_000, currUsage: usage,
  });
}

const prev180k: TokenUsage = { inputTokens: 500, cacheReadTokens: 177_000, cacheWriteTokens: 2_500, outputTokens: 50, totalPromptTokens: 180_000 };

describe("N07: the tolerated loss scales with the comparable prompt, not the previous one", () => {
  it("a prompt that shrank from 180,000 to 10,000 tokens and read 1,500 is a miss, not a healthy hit", () => {
    const prev = prevTurn({ model, system: sys("You are a coding agent."), tools, messages: history(40) }, prev180k);
    const messages = history(40);
    messages[1] = { role: "assistant", content: "Step 1: (output trimmed)" };
    const d = diagnose(prev, { model, system: sys("You are a coding agent."), tools, messages: messages.slice(0, 6) }, {
      inputTokens: 300, cacheReadTokens: 1_500, cacheWriteTokens: 8_200, outputTokens: 50, totalPromptTokens: 10_000,
    });
    expect(d.kind).toBe("HISTORY_MUTATED");
    expect(d.wastedTokens).toBe(8_500);
    // 15% of what could have been read survived: a partial hit.
    expect(d.summary).toMatch(/^Partial hit: /);
    expect(d.summary).toContain("Re-read 8,500 of 10,000 previously cached tokens");
  });

  it("an edited system prompt on a shrunken prompt is reported, not hidden behind the old prompt's margin", () => {
    const prev = prevTurn({ model, system: sys("You are a coding agent. Session 1."), tools, messages: history(40) }, prev180k);
    const d = diagnose(prev, { model, system: sys("You are a coding agent. Session 2."), tools, messages: history(4) }, {
      inputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 7_800, outputTokens: 50, totalPromptTokens: 8_000,
    });
    expect(d.kind).toBe("VOLATILE_SYSTEM");
    expect(d.wastedTokens).toBe(7_900);
    // 100 of 8,000 is a full miss, not a partial hit.
    expect(d.summary).not.toMatch(/^Partial hit: /);
  });

  it("the margin of a shrunken prompt is 5% of that prompt (floor 64 tokens)", () => {
    const prev = prevTurn({ model, system: sys("You are a coding agent."), tools, messages: history(40) }, prev180k);
    const body = { model, system: sys("You are a coding agent."), tools, messages: history(6) };
    const at = (read: number) =>
      diagnose(prev, body, { inputTokens: 10_000 - read, cacheReadTokens: read, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 });
    expect(at(9_500).kind).toBe("NONE");
    expect(at(9_499).kind).not.toBe("NONE");
    expect(at(9_499).wastedTokens).toBe(501);
  });

  it("a growing prompt keeps the previous prompt's margin", () => {
    const prev = prevTurn({ model, system: sys("You are a coding agent."), tools, messages: history(40) }, {
      inputTokens: 500, cacheReadTokens: 97_000, cacheWriteTokens: 2_500, outputTokens: 50, totalPromptTokens: 100_000,
    });
    const body = { model, system: sys("You are a coding agent."), tools, messages: history(42) };
    const at = (read: number) =>
      diagnose(prev, body, { inputTokens: 101_000 - read, cacheReadTokens: read, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 101_000 });
    expect(at(95_000).kind).toBe("NONE");
    expect(at(94_999).kind).toBe("LOOKBACK_MISS");
    expect(at(94_999).wastedTokens).toBe(5_001);
  });

  it("a local server that reused 15% of a shrunken prompt did not drop its slot", () => {
    const localPrev: TurnRecord = {
      ...prevTurn({ model: "qwen", messages: [{ role: "system", content: "s".repeat(400) }, ...history(40)] }, {
        inputTokens: 500, cacheReadTokens: 179_500, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 180_000,
      }),
      provider: "local-openai", endpoint: "/v1/chat/completions", model: "qwen",
    };
    const body = { model: "qwen", messages: [{ role: "system", content: "s".repeat(400) }, ...history(40), { role: "user", content: "next" }] };
    const d = diagnoseCacheBreak({
      provider: "local-openai", prevTurn: localPrev, currBody: Buffer.from(JSON.stringify(body), "utf8"), currModel: "qwen",
      currTimestampMs: localPrev.timestampMs + 20_000, currRequestStartMs: localPrev.timestampMs + 19_000,
      currUsage: { inputTokens: 8_500, cacheReadTokens: 1_500, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 },
    });
    expect(d.kind).not.toBe("SLOT_EVICTED");
    expect(d.summary).toMatch(/^Partial hit: /);
  });
});
