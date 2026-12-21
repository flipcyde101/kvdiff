import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { detectCompaction } from "../src/diff/compaction.js";
import type { BaselineRelation, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";
import { DEMO_SUMMARY_DETAIL, DEMO_SYSTEM, DEMO_TOOLS, keptPad } from "./helpers/compaction-sizes.js";

/**
 * Seventh review (Astra T01, R04, T04; Neon N08, N09). What the provider's token counts show about a
 * compaction's kept part (tools, system prompt) has two states, each with its own accounting:
 * - served: the cache reads reach an upper bound of the kept part's tokens (a token spans at least
 *   one byte, and the baseline's prompt held the kept part). A confirmed COMPACTED.
 * - unknown: anything else, a demonstrable shortfall included (owner decision, 2026-12-20, no
 *   compaction loss in 0.2.0). A possible compaction: no counted loss, and the loss is unmeasured.
 *   No breakpoint, lifetime or byte allowance turns it into a confirmation (T01, R04, N09).
 */

function prev(provider: ProviderKind, model: string, body: unknown, usage: TokenUsage, relation: BaselineRelation = "predecessor"): TurnRecord {
  return {
    id: 1, sessionId: "s", turnIndex: 3, timestampMs: 1_700_000_000_000, requestStartedMs: 1_700_000_000_000 - 300,
    provider, endpoint: "/v1/x", model, statusCode: 200, latencyMs: 300, healed: false, healChanges: [],
    usage, costUsd: 0.1,
    diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "ok", wastedUsd: 0, cacheHitRate: 0.9 },
    rawRequestBody: JSON.stringify(body),
    baselineRelation: relation,
  };
}

function diagnose(provider: ProviderKind, model: string, p: TurnRecord, curr: unknown, usage: TokenUsage, afterMs = 19_000) {
  return diagnoseCacheBreak({
    provider, prevTurn: p, currBody: Buffer.from(JSON.stringify(curr), "utf8"), currModel: model,
    currTimestampMs: p.timestampMs + afterMs + 1_000, currRequestStartMs: p.timestampMs + afterMs, currUsage: usage,
  });
}

const claude = "claude-sonnet-4-5";
/** English text of exactly `n` bytes: about four bytes a token, as providers count it. */
const prose = (n: number): string => "Read the file first, then change only the lines the task needs. ".repeat(Math.ceil(n / 64)).slice(0, n);
const CC_OPENING = "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: ";
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests again.` }));
const bigPrev: TokenUsage = { inputTokens: 100, cacheReadTokens: 120_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 122_000 };

// Neon N09's request: 16 KB of tools (~4,000 tokens), a 64 KB system prompt (~16,000 tokens) with a
// breakpoint on its last block in both requests, and 32 KB of compacted messages (~8,000 tokens).
const tools16k = Array.from({ length: 8 }, (_, i) => ({ name: `tool_${i}`, description: prose(1_900), input_schema: { type: "object" } }));
const system64k = [{ type: "text", text: prose(64_000), cache_control: { type: "ephemeral" } }];
const summary32k = { role: "user", content: CC_OPENING + prose(32_000) };
const n09Prev = prev("anthropic", claude, { model: claude, system: system64k, tools: tools16k, messages: history(30) }, bigPrev);
const n09Curr = { model: claude, system: system64k, tools: tools16k, messages: [summary32k] };

function expectUnmeasured(d: ReturnType<typeof diagnose>): void {
  expect(d.kind).toBe("NONE");
  expect(d.compaction).toMatchObject({ confidence: "possible", expected: false, evidenceGaps: [], prefixService: "unknown", recacheUsd: null });
  expect(d.wastedTokens).toBe(0);
  expect(d.wastedUsd).toBeNull();
  expect(d.wastedMs ?? null).toBeNull();
  expect(d.baselineInferred).toBe(true);
  expect(d.summary).toMatch(/^Possible context compaction/);
  expect(d.summary).toMatch(/no loss is counted/);
  expect(d.summary).toMatch(/unmeasured/);
  expect(d.summary).not.toMatch(/fully served|counted as an ordinary miss|cached once more/);
}

describe("N09: a breakpoint and a byte allowance confirm nothing", () => {
  it("the fixture is the reviewer's: ~20,000 kept tokens in ~80 KB, ~32 KB of new items", () => {
    const shape = detectCompaction("anthropic", JSON.parse(n09Prev.rawRequestBody), n09Curr)!;
    expect(shape.gaps).toEqual([]);
    expect(shape.keptPrefixBytes).toBeGreaterThan(79_000);
    expect(shape.newItemBytes).toBeGreaterThan(32_000);
    expect(shape.newItemBytes).toBeLessThan(32_400);
    expect(shape.followingItems).toBe(0);
    expect(shape.opaqueNewContent).toBe(false);
  });

  it("the whole 16,000-token system prompt missed (4,000 read): not confirmed, no exemption", () => {
    const d = diagnose("anthropic", claude, n09Prev, n09Curr, {
      inputTokens: 10, cacheReadTokens: 4_000, cacheWriteTokens: 23_990, outputTokens: 50, totalPromptTokens: 28_000,
    });
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction?.expected).toBe(false);
    expectUnmeasured(d);
  });

  it("one token read: never 'fully served from cache (1 prompt tokens)'", () => {
    const d = diagnose("anthropic", claude, n09Prev, n09Curr, {
      inputTokens: 10, cacheReadTokens: 1, cacheWriteTokens: 27_989, outputTokens: 50, totalPromptTokens: 28_000,
    });
    expectUnmeasured(d);
  });

  it("reads exactly covering the kept part (20,000) are no proof either: the counts cannot tell it from 17,000", () => {
    const usage = (read: number): TokenUsage => ({
      inputTokens: 10, cacheReadTokens: read, cacheWriteTokens: 28_000 - read - 10, outputTokens: 50, totalPromptTokens: 28_000,
    });
    const full = diagnose("anthropic", claude, n09Prev, n09Curr, usage(20_000));
    const short = diagnose("anthropic", claude, n09Prev, n09Curr, usage(17_000));
    expectUnmeasured(full);
    expectUnmeasured(short);
  });
});

describe("T01: elapsed time and breakpoints change no measurement", () => {
  const usage: TokenUsage = { inputTokens: 10, cacheReadTokens: 20_000, cacheWriteTokens: 7_990, outputTokens: 50, totalPromptTokens: 28_000 };

  it("the same counts 19 s and 301 s after the baseline give the same result, and no counted loss", () => {
    const soon = diagnose("anthropic", claude, n09Prev, n09Curr, usage, 19_000);
    const late = diagnose("anthropic", claude, n09Prev, n09Curr, usage, 301_000);
    expectUnmeasured(soon);
    expectUnmeasured(late);
    expect(late.kind).toBe(soon.kind);
    expect(late.wastedTokens).toBe(soon.wastedTokens);
    expect(late.compaction).toEqual(soon.compaction);
  });

  it("no breakpoint on the kept part: the same result", () => {
    const unmarked = [{ type: "text", text: system64k[0].text }];
    const p = prev("anthropic", claude, { model: claude, system: unmarked, tools: tools16k, messages: history(30) }, bigPrev);
    expectUnmeasured(diagnose("anthropic", claude, p, { model: claude, system: unmarked, tools: tools16k, messages: [summary32k] }, usage));
  });
});

describe("N08: a provider whose compactions cannot be confirmed keeps them possible, never a counted break", () => {
  it("Codex Responses compaction, 14 KB instructions (~3,500 tokens) fully served", () => {
    const gpt = "gpt-5.4";
    const instructions = prose(14_000);
    const rtools = [{ type: "function", name: "shell", parameters: { type: "object", properties: { cmd: { type: "string" } } } }];
    const items: unknown[] = [{ type: "message", role: "user", content: [{ type: "input_text", text: "Port the parser to streaming." }] }];
    for (let i = 0; i < 15; i++) {
      items.push({ type: "function_call", name: "shell", call_id: `c${i}`, arguments: `{"cmd":"rg parse ${i}"}` });
      items.push({ type: "function_call_output", call_id: `c${i}`, output: `src/parse.ts:${i}: fn parse()` });
    }
    const p = prev("openai", gpt, { model: gpt, instructions, tools: rtools, input: items }, {
      inputTokens: 1_000, cacheReadTokens: 39_000, cacheWriteTokens: 0, outputTokens: 300, totalPromptTokens: 40_000,
    });
    const curr = {
      model: gpt, instructions, tools: rtools,
      input: [{ type: "compaction", encrypted_content: "gAAAA" + "b".repeat(9_000) }, { role: "user", content: "Now write the chunk-boundary tests." }],
    };
    const d = diagnose("openai", gpt, p, curr, {
      inputTokens: 2_500, cacheReadTokens: 3_500, cacheWriteTokens: 0, outputTokens: 200, totalPromptTokens: 6_000,
    });
    expect(d.kind).not.toBe("HISTORY_MUTATED");
    expect(d.compaction?.evidenceGaps).not.toContain("prefix_not_served");
    expectUnmeasured(d);
  });
});

describe("served: the reads reach an upper bound of the kept part", () => {
  const system = "You are an expert TypeScript systems engineer working on the checkout-service monorepo.";
  const tools = DEMO_TOOLS;
  const p = prev("anthropic", claude, { model: claude, system, tools, messages: history(16) }, {
    inputTokens: 160, cacheReadTokens: 112_000, cacheWriteTokens: 4_640, outputTokens: 50, totalPromptTokens: 116_800,
  });
  const summaryItem = { role: "user", content: `${CC_OPENING}a per-event lock key now serializes the webhook deliveries.` };
  // R04: sized like the demo, so the request can hold the 82,800 tokens measured after the compaction.
  const pDemo = prev("anthropic", claude, { model: claude, system: DEMO_SYSTEM, tools, messages: history(16) }, p.usage);
  const demoSummary = { role: "user", content: `${summaryItem.content} ${DEMO_SUMMARY_DETAIL}` };
  const served: TokenUsage = { inputTokens: 160, cacheReadTokens: 78_000, cacheWriteTokens: 4_640, outputTokens: 520, totalPromptTokens: 82_800 };

  it("the summary alone: COMPACTED, the uncached tokens are its re-cache, writes reported apart (T04)", () => {
    const d = diagnose("anthropic", claude, pDemo, { model: claude, system: DEMO_SYSTEM, tools, messages: [demoSummary] }, served);
    expect(d.kind).toBe("COMPACTED");
    expect(d.compaction).toMatchObject({
      confidence: "confirmed", expected: true, prefixService: "served",
      keptPrefixTokens: 78_000, uncachedTokens: 4_800, rewrittenTokens: 4_800, cacheWriteTokens: 4_640,
    });
    expect(d.compaction!.attribution).toBeUndefined();
    expect(d.compaction!.evidenceGaps).toBeUndefined();
    expect(d.summary).toMatch(/4,800 prompt tokens, the summary, were processed without a cache read/);
    expect(d.summary).toMatch(/4,640 written to the cache, 160 as ordinary input/);
    expect(d.summary).not.toMatch(/cached once more|at most/);
  });

  it("a summary and the next request (R04): the figures bound the compaction's share from above, and say so", () => {
    const next = { role: "user", content: "Add a regression test that replays the same webhook twice in parallel." };
    const d = diagnose("anthropic", claude, pDemo, { model: claude, system: DEMO_SYSTEM, tools, messages: [demoSummary, next] }, served);
    expect(d.kind).toBe("COMPACTED");
    expect(d.compaction).toMatchObject({ confidence: "confirmed", prefixService: "served", uncachedTokens: 4_800, rewrittenTokens: 4_800, attribution: "upper_bound" });
    expect(d.compaction!.recacheUsd!).toBeCloseTo((4_640 * 3.45 + 160 * 2.7) / 1_000_000, 10);
    expect(d.summary).toMatch(/4,800 prompt tokens, the summary and what follows it, were processed without a cache read/);
    expect(d.summary).toMatch(/at most/);
    expect(d.summary).not.toMatch(/cached once more/);
  });

  it("a small summary and a large new task: the task is never stated as the compaction's own cost", () => {
    const task = { role: "user", content: `Refactor this module:\n${prose(80_000)}` };
    const d = diagnose("anthropic", claude, p, { model: claude, system, tools, messages: [summaryItem, task] }, {
      inputTokens: 10, cacheReadTokens: 20_000, cacheWriteTokens: 20_990, outputTokens: 520, totalPromptTokens: 41_000,
    });
    expect(d.kind).toBe("COMPACTED");
    expect(d.compaction).toMatchObject({ uncachedTokens: 21_000, attribution: "upper_bound" });
    expect(d.summary).toMatch(/at most/);
  });

  it("a provider without a cache-write count reports none", () => {
    const gpt = "gpt-5.4";
    // R04: the system message holds the 4,096 tokens read, and the summary the 2,300 uncached ones.
    const item = { role: "user", content: `Another language model started to solve this problem and produced a summary of its thinking process: done. ${prose(2_500)}` };
    const sysWith = (pad: string) => ({ role: "system", content: `You are Codex, a coding agent. ${pad}` });
    const sys = sysWith(keptPad("openai", (x) => [{ model: gpt, messages: [sysWith(x), ...history(16)] }, { model: gpt, messages: [sysWith(x), item] }], 3_996));
    const q = prev("openai", gpt, { model: gpt, messages: [sys, ...history(16)] }, {
      inputTokens: 2_000, cacheReadTokens: 60_000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 62_000, cacheWriteImplied: true,
    });
    const d = diagnose("openai", gpt, q, { model: gpt, messages: [sys, item] }, {
      inputTokens: 2_300, cacheReadTokens: 4_096, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 6_396, cacheWriteImplied: true,
    });
    expect(d.kind).toBe("COMPACTED");
    expect(d.compaction!.cacheWriteTokens).toBeUndefined();
    expect(d.summary).toMatch(/2,300 prompt tokens, the summary, were processed without a cache read/);
    expect(d.summary).not.toMatch(/written to the cache/);
  });
});

describe("an unserved kept part is no counted loss", () => {
  it("nothing read from cache, with more new bytes than uncached tokens: the kept part's share is unknown (eighth review, B8-01)", () => {
    const d = diagnose("anthropic", claude, n09Prev, n09Curr, {
      inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 27_990, outputTokens: 50, totalPromptTokens: 28_000,
    });
    expect(d.kind).not.toBe("COMPACTED");
    expectUnmeasured(d);
  });

  it("more uncached than the new items' bytes can hold: still no loss counted (owner decision, 2026-12-20)", () => {
    const small = { role: "user", content: `${CC_OPENING}a per-event lock now serializes the webhook deliveries.` };
    const d = diagnose("anthropic", claude, n09Prev, { model: claude, system: system64k, tools: tools16k, messages: [small] }, {
      inputTokens: 10, cacheReadTokens: 4_000, cacheWriteTokens: 15_990, outputTokens: 50, totalPromptTokens: 20_000,
    });
    expectUnmeasured(d);
    expect(d.compaction).not.toHaveProperty("keptShortfallTokens");
  });

  it("new items that point at content outside the request give no byte bound: unmeasured, not a counted loss", () => {
    const withImage = {
      role: "user",
      content: [
        { type: "text", text: `${CC_OPENING}a per-event lock now serializes the webhook deliveries.` },
      ],
    };
    const image = { role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.com/screens/checkout-flow.png" } }] };
    const curr = { model: claude, system: system64k, tools: tools16k, messages: [withImage, image] };
    expect(detectCompaction("anthropic", JSON.parse(n09Prev.rawRequestBody), curr)!.opaqueNewContent).toBe(true);
    const d = diagnose("anthropic", claude, n09Prev, curr, {
      inputTokens: 10, cacheReadTokens: 20_000, cacheWriteTokens: 1_590, outputTokens: 50, totalPromptTokens: 21_600,
    });
    expectUnmeasured(d);
  });
});

describe("unknown service on a healthy hit: a possible compaction whose loss is not measured (Astra B10-03)", () => {
  it("less than the ordinary margin uncached: NONE, an unknown loss, never $0", () => {
    const tiny = { role: "user", content: `${CC_OPENING}done.` };
    const d = diagnose("anthropic", claude, n09Prev, { model: claude, system: system64k, tools: tools16k, messages: [tiny] }, {
      inputTokens: 5, cacheReadTokens: 20_000, cacheWriteTokens: 55, outputTokens: 50, totalPromptTokens: 20_060,
    });
    expect(d.kind).toBe("NONE");
    expect(d.wastedTokens).toBe(0);
    expect(d.wastedUsd).toBeNull();
    expect(d.compaction).toMatchObject({ confidence: "possible", expected: false, evidenceGaps: [], prefixService: "unknown" });
    expect(d.summary).toMatch(/Possible context compaction/);
    expect(d.summary).toMatch(/not measured/);
    expect(d.summary).not.toMatch(/no loss is recorded/);
  });
});
