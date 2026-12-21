import { describe, it, expect } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import type { ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";
import { keptPad, prose } from "./helpers/compaction-sizes.js";

/**
 * Context compaction (Claude Code /compact and auto-compact, Codex compaction, Gemini CLI
 * compression): earlier messages are replaced by a summary while tools and the system prompt stay
 * identical. kvdiff reports it as COMPACTED, an expected one-time re-cache, not HISTORY_MUTATED.
 */

function prevTurn(provider: ProviderKind, model: string, body: unknown, usage: TokenUsage, endpoint = "/v1/x"): TurnRecord {
  return {
    id: 1,
    sessionId: "s",
    turnIndex: 7,
    timestampMs: 1_700_000_000_000,
    provider,
    endpoint,
    model,
    statusCode: 200,
    latencyMs: 300,
    healed: false,
    healChanges: [],
    usage,
    costUsd: 0.1,
    diagnosis: {
      kind: "NONE",
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "ok",
      wastedUsd: 0,
      cacheHitRate: 0.95,
    },
    rawRequestBody: JSON.stringify(body),
    // As the store's baseline selection marks the proven predecessor of a compacted request.
    baselineRelation: "predecessor",
  };
}

function diagnose(provider: ProviderKind, model: string, prev: TurnRecord, curr: unknown, usage: TokenUsage) {
  return diagnoseCacheBreak({
    provider,
    prevTurn: prev,
    currBody: Buffer.from(JSON.stringify(curr), "utf8"),
    currModel: model,
    currTimestampMs: prev.timestampMs + 20_000,
    currUsage: usage,
  });
}

const TOOLS_ANTHROPIC = [
  { name: "bash_exec", description: "Execute a shell command.", input_schema: { type: "object", properties: { cmd: { type: "string" } } } },
  { name: "edit_file", description: "Edit a file.", input_schema: { type: "object", properties: { path: { type: "string" } } } },
];

/** A long agent conversation: user prompt, then alternating assistant/user tool work. */
function anthropicHistory(n: number): Array<{ role: string; content: string }> {
  return Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: i === 0 ? "Fix the duplicate charge race in the webhook handler." : `Step ${i}: read src/webhooks/stripe.ts and ran the tests.`,
  }));
}

describe("COMPACTED: Anthropic Messages (Claude Code /compact)", () => {
  const model = "claude-sonnet-4-5";
  // R04: the kept part is as large as the 18,000 tokens read, and the summary as its 6,500 uncached ones.
  const systemWith = (pad: string) => [{ type: "text", text: `You are Claude Code. ${pad}`, cache_control: { type: "ephemeral" } }];
  const compactedMessages = [
    {
      role: "user",
      content:
        "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: we traced the race to a missing idempotency key and added a lock. " +
        prose(7_000),
    },
    { role: "user", content: "Now add a regression test." },
  ];
  const system = systemWith(
    keptPad(
      "anthropic",
      (pad) => [
        { model, system: systemWith(pad), tools: TOOLS_ANTHROPIC, messages: anthropicHistory(20) },
        { model, system: systemWith(pad), tools: TOOLS_ANTHROPIC, messages: compactedMessages },
      ],
      17_800
    )
  );
  const prev = prevTurn(
    "anthropic",
    model,
    { model, system, tools: TOOLS_ANTHROPIC, messages: anthropicHistory(20) },
    { inputTokens: 200, cacheReadTokens: 140_000, cacheWriteTokens: 9_800, outputTokens: 400, totalPromptTokens: 150_000 },
    "/v1/messages"
  );
  const compacted = {
    model,
    system,
    tools: TOOLS_ANTHROPIC,
    messages: compactedMessages,
  };
  const usage: TokenUsage = { inputTokens: 300, cacheReadTokens: 18_000, cacheWriteTokens: 6_200, outputTokens: 500, totalPromptTokens: 24_500 };

  it("reports COMPACTED with message counts, kept and rewritten tokens and the one-time cost", () => {
    const d = diagnose("anthropic", model, prev, compacted, usage);
    expect(d.kind).toBe("COMPACTED");
    expect(d.jsonPath).toMatch(/^\$\.messages\[0\]/);
    expect(d.compaction).toBeDefined();
    const c = d.compaction!;
    expect(c.messagesBefore).toBe(20);
    expect(c.messagesAfter).toBe(2);
    expect(c.keptMessages).toBe(0);
    expect(c.replacedMessages).toBe(20);
    expect(c.keptPrefixTokens).toBe(18_000);
    expect(c.uncachedTokens).toBe(6_500);
    // The summary's byte share of the rewritten history; the next prompt is new content.
    expect(c.rewrittenTokens + (c.newContentTokens ?? 0)).toBe(6_500);
    expect(c.rewrittenTokens).toBeGreaterThan(c.newContentTokens ?? 0);
    expect(c.expected).toBe(true);
    expect(c.confidence).toBe("confirmed");
    // claude-sonnet-4-5: 6,200 written at $3.75/M and 300 uncached at $3/M, less the $0.30/M cache read rate,
    // scaled to the summary's share.
    const expectedUsd = ((6_200 * (3.75 - 0.3) + 300 * (3 - 0.3)) / 1_000_000) * (c.rewrittenTokens / 6_500);
    expect(c.recacheUsd).toBeCloseTo(expectedUsd, 10);
    expect(d.wastedUsd).toBeCloseTo(expectedUsd, 10);
    expect(d.wastedTokens).toBe(c.rewrittenTokens);
    expect(d.summary).toContain("20 → 2 messages");
    expect(d.summary).toContain("18,000");
    expect(d.summary).toContain("6,500");
    expect(d.summary).toMatch(/one miss per compaction is expected/i);
    expect(d.summary).toMatch(/cache_control/);
  });

  it("is reported even when the shrunken prompt loses fewer tokens than the healthy-hit margin", () => {
    // 150k -> 24.5k: losing 6.5k is under 5% of the old prompt, but the history was still rewritten.
    const d = diagnose("anthropic", model, prev, compacted, usage);
    expect(d.kind).toBe("COMPACTED");
  });

  it("without summary wording a replaced history is only a possible compaction, with ordinary accounting", () => {
    const plain = { ...compacted, messages: [{ role: "user", content: "Context: lock added, keys fixed." }, { role: "user", content: "Next task." }] };
    const d = diagnose("anthropic", model, prev, plain, usage);
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction).toMatchObject({ confidence: "possible", expected: false, evidenceGaps: ["no_summary_marker"] });
  });

  it("states the cost as unknown (null) for a model without a verified price", () => {
    const unknownModel = "claude-mystery-9";
    const p = { ...prev, model: unknownModel };
    const d = diagnose("anthropic", unknownModel, p, { ...compacted, model: unknownModel }, usage);
    expect(d.kind).toBe("COMPACTED");
    expect(d.compaction!.recacheUsd).toBeNull();
    expect(d.wastedUsd).toBeNull();
    expect(d.summary).toMatch(/price unknown/i);
  });

  it("keeps HISTORY_MUTATED for one old message edited in place (same count)", () => {
    const edited = anthropicHistory(20);
    edited[5] = { role: "assistant", content: "Step 5: (edited) read a different file." };
    const d = diagnose("anthropic", model, prev, { model, system, tools: TOOLS_ANTHROPIC, messages: [...edited, { role: "user", content: "go" }] }, {
      inputTokens: 300,
      cacheReadTokens: 60_000,
      cacheWriteTokens: 92_000,
      outputTokens: 300,
      totalPromptTokens: 152_300,
    });
    expect(d.kind).toBe("HISTORY_MUTATED");
    expect(d.compaction).toBeUndefined();
  });

  it("keeps HISTORY_MUTATED for a rewind (tail dropped, new short prompt, no summary)", () => {
    const rewound = [...anthropicHistory(9), { role: "assistant", content: "Different answer." }];
    const d = diagnose("anthropic", model, prev, { model, system, tools: TOOLS_ANTHROPIC, messages: rewound }, {
      inputTokens: 300,
      cacheReadTokens: 40_000,
      cacheWriteTokens: 30_500,
      outputTokens: 300,
      totalPromptTokens: 70_800,
    });
    expect(d.kind).toBe("HISTORY_MUTATED");
  });

  it("is not COMPACTED when the system prompt changed too (that break comes first)", () => {
    const d = diagnose(
      "anthropic",
      model,
      prev,
      { ...compacted, system: [{ type: "text", text: "You are Claude Code. Now: 12:01" }] },
      { ...usage, cacheReadTokens: 0, cacheWriteTokens: 24_200 }
    );
    expect(d.kind).toBe("VOLATILE_SYSTEM");
  });
});

describe("COMPACTED: OpenAI", () => {
  const model = "gpt-5.4";
  const tools = [{ type: "function", name: "shell", parameters: { type: "object", properties: { cmd: { type: "string" } } } }];
  const instructions = "You are Codex, a coding agent.";
  const envContext = { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd=/repo</environment_context>" }] };

  function codexItems(n: number): unknown[] {
    const items: unknown[] = [envContext, { type: "message", role: "user", content: [{ type: "input_text", text: "Port the parser to streaming." }] }];
    for (let i = 0; i < n; i++) {
      items.push({ type: "function_call", name: "shell", call_id: `c${i}`, arguments: `{"cmd":"rg parse ${i}"}` });
      items.push({ type: "function_call_output", call_id: `c${i}`, output: `src/parse.ts:${i}: fn parse()` });
    }
    return items;
  }

  it("Codex-style summary behind a kept context item stays advisory: the summary must be the first item (R02)", () => {
    const prev = prevTurn(
      "openai",
      model,
      { model, instructions, tools, input: codexItems(15) },
      { inputTokens: 1_000, cacheReadTokens: 60_000, cacheWriteTokens: 0, outputTokens: 300, totalPromptTokens: 61_000 },
      "/v1/responses"
    );
    const curr = {
      model,
      instructions,
      tools,
      input: [
        envContext,
        {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "Another language model started to solve this problem and produced a summary of its thinking process: parser split into a tokenizer and a state machine.",
            },
          ],
        },
      ],
    };
    const d = diagnose("openai", model, prev, curr, {
      inputTokens: 2_300,
      cacheReadTokens: 4_096,
      cacheWriteTokens: 0,
      outputTokens: 200,
      totalPromptTokens: 6_396,
    });
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction).toMatchObject({ messagesBefore: 32, messagesAfter: 2, keptMessages: 1, confidence: "possible", expected: false });
    expect(d.compaction!.evidenceGaps).toContain("no_summary_marker");
  });

  it("detects Chat Completions compaction behind leading system messages", () => {
    const sys = { role: "system", content: "You are a coding agent." };
    const hist = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `turn ${i} details` }));
    const prev = prevTurn(
      "openai",
      model,
      { model, tools, messages: [sys, ...hist] },
      { inputTokens: 500, cacheReadTokens: 30_000, cacheWriteTokens: 0, outputTokens: 100, totalPromptTokens: 30_500 },
      "/v1/chat/completions"
    );
    const d = diagnose("openai", model, prev, { model, tools, messages: [sys, { role: "user", content: `This session is being continued from a previous conversation. Summary so far: ${prose(1_600)}` }, { role: "user", content: "continue" }] }, {
      inputTokens: 700,
      cacheReadTokens: 2_048,
      cacheWriteTokens: 0,
      outputTokens: 100,
      totalPromptTokens: 2_748,
    });
    expect(d.kind).toBe("COMPACTED");
    expect(d.compaction).toMatchObject({ messagesBefore: 12, messagesAfter: 2, keptMessages: 0 });
  });

  it("keeps HISTORY_MUTATED for an edited Responses item with the same count", () => {
    const items = codexItems(15);
    const prev = prevTurn(
      "openai",
      model,
      { model, instructions, tools, input: items },
      { inputTokens: 1_000, cacheReadTokens: 60_000, cacheWriteTokens: 0, outputTokens: 300, totalPromptTokens: 61_000 },
      "/v1/responses"
    );
    const edited = [...items];
    edited[6] = { type: "function_call_output", call_id: "c2", output: "(truncated)" };
    const d = diagnose("openai", model, prev, { model, instructions, tools, input: edited }, {
      inputTokens: 50_000,
      cacheReadTokens: 11_008,
      cacheWriteTokens: 0,
      outputTokens: 300,
      totalPromptTokens: 61_008,
    });
    expect(d.kind).toBe("HISTORY_MUTATED");
  });
});

describe("COMPACTED: Gemini contents (Gemini CLI compression)", () => {
  const model = "gemini-3.1-pro-preview";
  const tools = [{ functionDeclarations: [{ name: "read_file", parameters: { type: "object" } }] }];
  const contents = Array.from({ length: 14 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "model",
    parts: [{ text: `step ${i}: looked at the build` }],
  }));
  // R04: the kept part holds the 6,000 tokens read, and the snapshot the 1,500 uncached ones.
  const snapshot = [
    { role: "user", parts: [{ text: `<state_snapshot>build fixed, tests pending. ${prose(1_700)}</state_snapshot>` }] },
    { role: "model", parts: [{ text: "Got it. Thanks for the additional context!" }] },
    { role: "user", parts: [{ text: "run the tests" }] },
  ];
  const instructionWith = (pad: string) => ({ parts: [{ text: `You are Gemini CLI. ${pad}` }] });
  const systemInstruction = instructionWith(
    keptPad("gemini", (pad) => [{ systemInstruction: instructionWith(pad), tools, contents }, { systemInstruction: instructionWith(pad), tools, contents: snapshot }], 5_900)
  );
  const prev = prevTurn(
    "gemini",
    model,
    { systemInstruction, tools, contents },
    { inputTokens: 4_000, cacheReadTokens: 80_000, cacheWriteTokens: 0, outputTokens: 200, totalPromptTokens: 84_000 },
    "/v1beta/models/gemini-3.1-pro-preview:generateContent"
  );

  it("detects compression into a state snapshot plus the next prompt", () => {
    const d = diagnose(
      "gemini",
      model,
      prev,
      {
        systemInstruction,
        tools,
        contents: snapshot,
      },
      { inputTokens: 1_500, cacheReadTokens: 6_000, cacheWriteTokens: 0, outputTokens: 100, totalPromptTokens: 7_500 }
    );
    expect(d.kind).toBe("COMPACTED");
    expect(d.jsonPath).toMatch(/^\$\.contents\[0\]/);
    expect(d.compaction).toMatchObject({
      messagesBefore: 14,
      messagesAfter: 3,
      keptPrefixTokens: 6_000,
      uncachedTokens: 1_500,
    });
    const c = d.compaction!;
    expect(c.rewrittenTokens + (c.newContentTokens ?? 0)).toBe(1_500);
    expect(c.recacheUsd).toBeCloseTo(((1_500 * (2 - 0.2)) / 1_000_000) * (c.rewrittenTokens / 1_500), 10);
  });

  it("keeps HISTORY_MUTATED for one edited content with the same count", () => {
    const edited = contents.map((c) => ({ ...c }));
    edited[3] = { role: "model", parts: [{ text: "step 3: (edited)" }] };
    const d = diagnose("gemini", model, prev, { systemInstruction, tools, contents: [...edited, { role: "user", parts: [{ text: "go" }] }] }, {
      inputTokens: 70_000,
      cacheReadTokens: 14_000,
      cacheWriteTokens: 0,
      outputTokens: 100,
      totalPromptTokens: 84_100,
    });
    expect(d.kind).toBe("HISTORY_MUTATED");
  });
});
