import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import type { BaselineRelation, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";
import { keptPad, prose } from "./helpers/compaction-sizes.js";

/**
 * R02/R04 (third review): COMPACTED removes a turn from breaks and losses, so it needs strong
 * structural evidence. Anything weaker keeps ordinary miss accounting, with at most a note.
 */

function prev(
  provider: ProviderKind,
  model: string,
  body: unknown,
  usage: TokenUsage,
  relation: BaselineRelation | "none" = "predecessor"
): TurnRecord {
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
    ...(relation !== "none" ? { baselineRelation: relation } : {}),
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
const tools = [
  { name: "bash_exec", description: "Execute a shell command in the workspace.", input_schema: { type: "object", properties: { cmd: { type: "string" } } } },
  { name: "edit_file", description: "Apply a replacement edit to a file.", input_schema: { type: "object", properties: { path: { type: "string" } } } },
];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: i === 0 ? "Fix the duplicate charge race in the webhook handler." : `Step ${i}: read src/webhooks/stripe.ts and ran the tests again.`,
  }));
const CC_SUMMARY =
  "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: " +
  "the race came from two webhook deliveries passing the idempotency check together; a per-event lock now serializes them and the handler tests pass.";

/**
 * A system prompt and a summary as large as a confirmed compaction's token counts say (R04): the kept
 * part's bound lands just under the tokens read, and the summary holds the uncached ones.
 */
function sized(prevMessages: unknown[], next: unknown[], read: number, uncached: number) {
  const messages = [{ role: "user", content: `${CC_SUMMARY} ${prose(uncached + 400)}` }, ...next];
  const sys = (pad: string) => [{ ...system[0], text: `${system[0].text} ${pad}` }];
  const pad = keptPad("anthropic", (x) => [{ model, system: sys(x), tools, messages: prevMessages }, { model, system: sys(x), tools, messages }], read - 200);
  return { system: sys(pad), messages };
}

describe("R02: ordinary edits are never an expected compaction", () => {
  it("the reviewer's example: shortening the last user instruction to 'Summarize this' stays an ordinary miss", () => {
    const before = [
      { role: "user", content: "Inspect the build output" },
      { role: "assistant", content: "I found several warnings" },
      { role: "user", content: "Give me a detailed summary of the build warnings and their causes" },
    ];
    const after = [before[0], before[1], { role: "user", content: "Summarize this" }];
    const p = prev("anthropic", model, { model, system, tools, messages: before }, {
      inputTokens: 100, cacheReadTokens: 9_000, cacheWriteTokens: 900, outputTokens: 50, totalPromptTokens: 10_000,
    });
    const d = diagnose("anthropic", model, p, { model, system, tools, messages: after }, {
      inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 7_800, outputTokens: 50, totalPromptTokens: 9_900,
    });
    expect(d.kind).toBe("HISTORY_MUTATED");
    expect(d.compaction).toBeUndefined();
    expect(d.wastedTokens).toBe(7_900);
  });

  it("a two-message in-place edit stays HISTORY_MUTATED", () => {
    const p = prev("anthropic", model, { model, system, tools, messages: [{ role: "user", content: "summarize the log" }, { role: "assistant", content: "long answer ..." }] }, {
      inputTokens: 100, cacheReadTokens: 5_000, cacheWriteTokens: 100, outputTokens: 50, totalPromptTokens: 5_200,
    });
    const d = diagnose("anthropic", model, p, { model, system, tools, messages: [{ role: "user", content: "summary please" }, { role: "assistant", content: "short" }] }, {
      inputTokens: 100, cacheReadTokens: 1_000, cacheWriteTokens: 3_000, outputTokens: 50, totalPromptTokens: 4_100,
    });
    expect(d.kind).toBe("HISTORY_MUTATED");
    expect(d.compaction).toBeUndefined();
  });

  it("a shorter unrelated task sharing the system prompt is at most a possible compaction, counted as a miss", () => {
    const p = prev("anthropic", model, { model, system, tools, messages: history(12) }, {
      inputTokens: 100, cacheReadTokens: 58_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 60_000,
    });
    const d = diagnose("anthropic", model, p, { model, system, tools, messages: [{ role: "user", content: "Write a haiku about caches." }] }, {
      inputTokens: 100, cacheReadTokens: 8_000, cacheWriteTokens: 300, outputTokens: 50, totalPromptTokens: 8_400,
    });
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction?.confidence).toBe("possible");
    expect(d.compaction?.expected).toBe(false);
    expect(d.compaction?.evidenceGaps).toContain("no_summary_marker");
    expect(d.summary).toMatch(/possibly a context compaction/i);
  });

  it("summary wording without a proven predecessor baseline is only possible", () => {
    const p = prev("anthropic", model, { model, system, tools, messages: history(12) }, {
      inputTokens: 100, cacheReadTokens: 58_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 60_000,
    }, "unproven");
    const d = diagnose("anthropic", model, p, { model, system, tools, messages: [{ role: "user", content: CC_SUMMARY }, { role: "user", content: "add a test" }] }, {
      inputTokens: 100, cacheReadTokens: 8_000, cacheWriteTokens: 2_900, outputTokens: 50, totalPromptTokens: 11_000,
    });
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction?.evidenceGaps).toContain("baseline_not_proven");
  });

  it("a caller-supplied baseline without a relation is not proof either", () => {
    const p = prev("anthropic", model, { model, system, tools, messages: history(12) }, {
      inputTokens: 100, cacheReadTokens: 58_000, cacheWriteTokens: 1_900, outputTokens: 50, totalPromptTokens: 60_000,
    }, "none");
    const d = diagnose("anthropic", model, p, { model, system, tools, messages: [{ role: "user", content: CC_SUMMARY }, { role: "user", content: "add a test" }] }, {
      inputTokens: 100, cacheReadTokens: 8_000, cacheWriteTokens: 2_900, outputTokens: 50, totalPromptTokens: 11_000,
    });
    expect(d.kind).not.toBe("COMPACTED");
  });

  it("too few replaced messages is not confirmed even with summary wording", () => {
    const p = prev("anthropic", model, { model, system, tools, messages: history(3) }, {
      inputTokens: 100, cacheReadTokens: 9_000, cacheWriteTokens: 900, outputTokens: 50, totalPromptTokens: 10_000,
    });
    const d = diagnose("anthropic", model, p, { model, system, tools, messages: [{ role: "user", content: CC_SUMMARY }] }, {
      inputTokens: 100, cacheReadTokens: 8_000, cacheWriteTokens: 900, outputTokens: 50, totalPromptTokens: 9_000,
    });
    expect(d.kind).not.toBe("COMPACTED");
  });
});

describe("R04: the uncached prompt is not all compaction cost", () => {
  const big = sized(history(16), [{ role: "user", content: "Add a regression test that replays the same webhook twice." }], 78_000, 4_800);
  const p = prev("anthropic", model, { model, system: big.system, tools, messages: history(16) }, {
    inputTokens: 160, cacheReadTokens: 112_000, cacheWriteTokens: 4_640, outputTokens: 50, totalPromptTokens: 116_800,
  });
  const curr = { model, system: big.system, tools, messages: big.messages };

  it("an expired prefix (nothing read from cache) is no confirmation, and no invented loss (eighth review, B8-01)", () => {
    const d = diagnose("anthropic", model, p, curr, {
      inputTokens: 160, cacheReadTokens: 0, cacheWriteTokens: 82_640, outputTokens: 50, totalPromptTokens: 82_800,
    });
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction?.prefixService).not.toBe("served");
    // Zero reads do not say how many of the uncached tokens were the kept part's: the loss is
    // unmeasured, never the whole prompt.
    expect(d.wastedTokens ?? 0).toBe(0);
    expect(d.wastedUsd).toBeNull();
  });

  it("a confirmed compaction reports every uncached token, as an upper bound when a request follows the summary: no estimated split (R04)", () => {
    const d = diagnose("anthropic", model, p, curr, {
      inputTokens: 160, cacheReadTokens: 78_000, cacheWriteTokens: 4_640, outputTokens: 50, totalPromptTokens: 82_800,
    });
    expect(d.kind).toBe("COMPACTED");
    const c = d.compaction!;
    expect(c.confidence).toBe("confirmed");
    expect(c.expected).toBe(true);
    expect(c.uncachedTokens).toBe(4_800);
    expect(c.rewrittenTokens).toBe(4_800);
    // Round 7: the request after the summary is in the same count, so the figures bound the
    // compaction's own share from above; nothing splits them.
    expect(c.attribution).toBe("upper_bound");
    expect(c.newContentTokens).toBeUndefined();
    expect(d.wastedTokens).toBe(4_800);
    // Counterfactual premium over reading every uncached token from cache.
    expect(c.recacheUsd!).toBeCloseTo((4_640 * (3.75 - 0.3) + 160 * (3 - 0.3)) / 1_000_000, 8);
    expect(d.summary).toMatch(/4,800 prompt tokens/);
    expect(d.summary).not.toMatch(/byte share/);
  });
});

describe("real agent shapes stay confirmed", () => {
  it("Claude Code /compact: the whole history replaced by the continuation summary", () => {
    const sz = sized(history(20), [{ role: "user", content: "Now add a regression test." }], 18_000, 6_500);
    const p = prev("anthropic", model, { model, system: sz.system, tools, messages: history(20) }, {
      inputTokens: 200, cacheReadTokens: 140_000, cacheWriteTokens: 9_800, outputTokens: 400, totalPromptTokens: 150_000,
    });
    const d = diagnose("anthropic", model, p, { model, system: sz.system, tools, messages: sz.messages }, {
      inputTokens: 300, cacheReadTokens: 18_000, cacheWriteTokens: 6_200, outputTokens: 500, totalPromptTokens: 24_500,
    });
    expect(d.kind).toBe("COMPACTED");
    expect(d.compaction).toMatchObject({ messagesBefore: 20, messagesAfter: 2, keptMessages: 0, replacedMessages: 20, uncachedTokens: 6_500 });
  });

  it("Codex Responses compaction: 31 items replaced by one summary item (the first item, R02)", () => {
    const rtools = [{ type: "function", name: "shell", parameters: { type: "object", properties: { cmd: { type: "string" } } } }];
    const env = { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd=/repo</environment_context>" }] };
    const items: unknown[] = [{ type: "message", role: "user", content: [{ type: "input_text", text: "Port the parser to streaming." }] }];
    for (let i = 0; i < 15; i++) {
      items.push({ type: "function_call", name: "shell", call_id: `c${i}`, arguments: `{"cmd":"rg parse ${i}"}` });
      items.push({ type: "function_call_output", call_id: `c${i}`, output: `src/parse.ts:${i}: fn parse()` });
    }
    const summary = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: `Another language model started to solve this problem and produced a summary of its thinking process: the parser was split into a tokenizer and a state machine, with tests for chunk boundaries still to write. ${prose(2_500)}` }],
    };
    // R04: the instructions hold the 4,096 tokens read, and the summary the 2,300 uncached ones.
    const pad = keptPad("openai", (x) => [
      { model: "gpt-5.4", instructions: `You are Codex, a coding agent. ${x}`, tools: rtools, input: items },
      { model: "gpt-5.4", instructions: `You are Codex, a coding agent. ${x}`, tools: rtools, input: [summary] },
    ], 3_996);
    const instructions = `You are Codex, a coding agent. ${pad}`;
    const p = prev("openai", "gpt-5.4", { model: "gpt-5.4", instructions, tools: rtools, input: items }, {
      inputTokens: 1_000, cacheReadTokens: 60_000, cacheWriteTokens: 0, outputTokens: 300, totalPromptTokens: 61_000,
    });
    const d = diagnose("openai", "gpt-5.4", p, { model: "gpt-5.4", instructions, tools: rtools, input: [summary] }, {
      inputTokens: 2_300, cacheReadTokens: 4_096, cacheWriteTokens: 0, outputTokens: 200, totalPromptTokens: 6_396,
    });
    expect(d.kind).toBe("COMPACTED");
    expect(d.compaction).toMatchObject({ messagesBefore: 31, messagesAfter: 1, keptMessages: 0, replacedMessages: 31 });
    // The summary is the only new item, so all of the uncached tokens are its re-cache.
    expect(d.compaction!.rewrittenTokens).toBe(2_300);
  });

  it("tools changed in the same request: not a compaction (the earlier break wins)", () => {
    const p = prev("anthropic", model, { model, system, tools, messages: history(20) }, {
      inputTokens: 200, cacheReadTokens: 140_000, cacheWriteTokens: 9_800, outputTokens: 400, totalPromptTokens: 150_000,
    });
    const d = diagnose("anthropic", model, p, { model, system, tools: [tools[1], tools[0]], messages: [{ role: "user", content: CC_SUMMARY }] }, {
      inputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 24_200, outputTokens: 500, totalPromptTokens: 24_500,
    });
    expect(d.kind).toBe("TOOL_REORDER");
  });
});
