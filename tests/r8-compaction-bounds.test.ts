import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { detectCompaction } from "../src/diff/compaction.js";
import type { BaselineRelation, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Eighth review (Astra B8-01, R04, T01; Neon R06, R12). The byte sizes a compaction diagnosis rests on
 * must be real bounds, and only the kept part's own shortfall can be a loss:
 * - cache_control is removed only where the provider defines a breakpoint, never from a tool's schema
 *   or a tool call's arguments (R04-B, T01);
 * - content whose tokens its bytes do not bound (inline media and documents, server-defined tools,
 *   MCP servers) gives no bound (R06, R12);
 * - full service needs reads that reach the bound, with no tolerance (R04-A), a measured baseline and
 *   a kept part bigger than nothing (R06, Neon S04);
 * - no compaction loss is counted (owner decision, 2026-12-20): an unconfirmed agent compaction,
 *   an empty kept part included, has its loss unmeasured, never the new content behind it (B8-01).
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

function diagnose(provider: ProviderKind, model: string, p: TurnRecord, curr: unknown, usage: TokenUsage) {
  return diagnoseCacheBreak({
    provider, prevTurn: p, currBody: Buffer.from(JSON.stringify(curr), "utf8"), currModel: model,
    currTimestampMs: p.timestampMs + 20_000, currRequestStartMs: p.timestampMs + 19_000, currUsage: usage,
  });
}

const claude = "claude-sonnet-4-5";
const prose = (n: number): string => "Read the file first, then change only the lines the task needs. ".repeat(Math.ceil(n / 64)).slice(0, n);
const CC_OPENING = "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: ";
const summary = (n = 0) => ({ role: "user", content: `${CC_OPENING}a per-event lock key now serializes the webhook deliveries.${prose(n)}` });
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests again.` }));
const usage = (read: number, total: number): TokenUsage => ({
  inputTokens: 10, cacheReadTokens: read, cacheWriteTokens: total - read - 10, outputTokens: 50, totalPromptTokens: total,
});
const bigPrev = usage(70_000, 80_000);

/** No counted loss: a confirmed compaction's tokens are its expected re-cache, anything else records none. */
function expectNoCountedLoss(d: ReturnType<typeof diagnose>): void {
  expect(d.kind).not.toBe("HISTORY_MUTATED");
  if (d.kind !== "COMPACTED") expect(d.wastedTokens ?? 0).toBe(0);
}

describe("B8-01: an empty kept part counts no loss", () => {
  it("no tools, no system prompt, no kept messages, zero reads: no ordinary loss, and no confirmation (Neon S04)", () => {
    const p = prev("anthropic", claude, { model: claude, messages: history(20) }, bigPrev);
    const curr = { model: claude, messages: [summary()] };
    const shape = detectCompaction("anthropic", JSON.parse(p.rawRequestBody), curr)!;
    expect(shape.gaps).toEqual([]);
    expect(shape.keptTokenBound).toBe(0);
    const d = diagnose("anthropic", claude, p, curr, { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 8_000, outputTokens: 50, totalPromptTokens: 8_000 });
    expectNoCountedLoss(d);
    // A bound of 0 confirms nothing: a possible compaction whose loss is not measured.
    expect(d.kind).toBe("NONE");
    expect(d.wastedUsd).toBeNull();
    expect(d.compaction).toMatchObject({ confidence: "possible", evidenceGaps: [], prefixService: "unknown" });
    expect(d.summary).toMatch(/nothing is kept in front of the summary/);
    expect(d.summary).not.toMatch(/fully served from cache/);
  });

  it("empty system values and tool lists count as nothing kept", () => {
    const p = prev("anthropic", claude, { model: claude, system: [], tools: [], messages: history(20) }, bigPrev);
    const shape = detectCompaction("anthropic", JSON.parse(p.rawRequestBody), { model: claude, system: "", tools: [], messages: [summary()] })!;
    expect(shape.keptTokenBound).toBe(0);
  });

  it("an OpenAI request with instructions keeps something", () => {
    const gpt = "gpt-5.4";
    const body = (input: unknown[]) => ({ model: gpt, instructions: "You are Codex.", input });
    const item = { role: "user", content: "Another language model started to solve this problem and produced a summary of its thinking process: done." };
    const shape = detectCompaction("openai", body(history(12)), body([item]))!;
    expect(shape.keptTokenBound).toBeGreaterThan(0);
  });
});

describe("B8-01: an unserved kept part counts no loss, and never the new content", () => {
  // ~4,000 tokens of tools and system prompt in ~16 KB; a small summary, then a 45,000-token task.
  const system = prose(12_000);
  const tools = [{ name: "shell", description: prose(4_000), input_schema: { type: "object" } }];
  const p = prev("anthropic", claude, { model: claude, system, tools, messages: history(20) }, usage(110_000, 120_000));

  it("more uncached than the summary's bytes can hold: no loss counted, the loss not measured (no shortfall)", () => {
    const curr = { model: claude, system, tools, messages: [summary()] };
    const shape = detectCompaction("anthropic", JSON.parse(p.rawRequestBody), curr)!;
    expect(shape.newItemBytes).toBeLessThan(400);
    // 1,000 of the kept part read; 9,000 uncached, far more than the summary's bytes can hold.
    const d = diagnose("anthropic", claude, p, curr, usage(1_000, 10_000));
    expect(d.kind).toBe("NONE");
    expect(d.compaction).toMatchObject({ confidence: "possible", evidenceGaps: [], prefixService: "unknown" });
    expect(d.compaction).not.toHaveProperty("keptShortfallTokens");
    expect(d.wastedTokens).toBe(0);
    expect(d.wastedUsd).toBeNull();
    expect(d.summary).not.toMatch(/at least/);
  });

  it("zero reads with a large new task: the kept part's loss cannot be told from the task, so none is counted", () => {
    const task = { role: "user", content: `Refactor this module:\n${prose(180_000)}` };
    const d = diagnose("anthropic", claude, p, { model: claude, system, tools, messages: [summary(), task] }, usage(0, 50_000));
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.wastedTokens ?? 0).toBe(0);
    expect(d.wastedUsd).toBeNull();
    expect(d.compaction).toMatchObject({ prefixService: "unknown", evidenceGaps: [] });
  });
});

describe("R04-A: a tolerance is not proof of full service", () => {
  it("a 16-token shortfall inside the 64-token floor is not served", () => {
    // ~150 kept tokens in 600 bytes, a 32-token history, 134 read: the old predicate's 134 + 64 >= 182.
    const system = prose(600);
    const p = prev("anthropic", claude, { model: claude, system, messages: history(6) }, usage(150, 182));
    const d = diagnose("anthropic", claude, p, { model: claude, system, messages: [summary()] }, usage(134, 200));
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction?.prefixService).not.toBe("served");
  });
});

describe("R04-B and T01: cache_control is removed only at breakpoints", () => {
  it("a tool schema property named cache_control counts toward the kept part's bytes", () => {
    const doc = prose(20_000);
    const tools = [{ name: "configure", description: "Configure caching.", input_schema: { type: "object", properties: { cache_control: { type: "string", description: doc } } }, cache_control: { type: "ephemeral" } }];
    const p = prev("anthropic", claude, { model: claude, tools, messages: history(20) }, bigPrev);
    const shape = detectCompaction("anthropic", JSON.parse(p.rawRequestBody), { model: claude, tools, messages: [summary()] })!;
    expect(shape.keptPrefixBytes).toBeGreaterThan(20_000);
    // The breakpoint itself is not prompt.
    expect(JSON.stringify(shape)).not.toContain("ephemeral");
  });

  it("the property's documentation keeps a 4,000-token read from proving full service", () => {
    const doc = prose(80_000);
    const tools = [{ name: "configure", description: "Configure caching.", input_schema: { type: "object", properties: { cache_control: { type: "string", description: doc } } } }];
    const p = prev("anthropic", claude, { model: claude, tools, messages: history(20) }, usage(110_000, 120_000));
    const d = diagnose("anthropic", claude, p, { model: claude, tools, messages: [summary()] }, usage(4_000, 21_000));
    expect(d.kind).not.toBe("COMPACTED");
  });

  it("a tool call argument named cache_control counts toward the new items' bytes: a served prefix is no loss", () => {
    const system = prose(80_000);
    const call = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "configure", input: { cache_control: prose(60_000) } }] };
    const p = prev("anthropic", claude, { model: claude, system, messages: history(20) }, usage(110_000, 120_000));
    const curr = { model: claude, system, messages: [summary(), call] };
    const shape = detectCompaction("anthropic", JSON.parse(p.rawRequestBody), curr)!;
    expect(shape.newItemBytes).toBeGreaterThan(60_000);
    // 20,000 kept tokens served, 15,000 uncached replacement tokens.
    const d = diagnose("anthropic", claude, p, curr, usage(20_000, 35_000));
    expect(d.compaction?.evidenceGaps ?? []).not.toContain("prefix_not_served");
    expect(d.kind).not.toBe("HISTORY_MUTATED");
    expect(d.wastedTokens ?? 0).toBe(0);
  });

  it("breakpoints on a tool, a system block, a content block and a tool_result's block are still ignored", () => {
    const tools = [{ name: "shell", description: "Run.", input_schema: { type: "object" } }];
    const system = [{ type: "text", text: "Be careful." }];
    const marked = (v: Record<string, unknown>) => ({ ...v, cache_control: { type: "ephemeral" } });
    const turn = (mark: boolean) => [
      { role: "user", content: [mark ? marked({ type: "text", text: "Fix it." }) : { type: "text", text: "Fix it." }, { type: "text", text: "Please." }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "shell", input: { cmd: "ls" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [mark ? marked({ type: "text", text: "a.ts" }) : { type: "text", text: "a.ts" }] }] },
      ...history(6),
    ];
    const p = { model: claude, tools: tools.map(marked), system: system.map(marked), messages: turn(true) };
    const c = { model: claude, tools, system, messages: [summary()] };
    const shape = detectCompaction("anthropic", p, c)!;
    expect(shape.gaps).not.toContain("context_changed");
    // A history that only moved its breakpoints is not rewritten.
    expect(detectCompaction("anthropic", { ...p, messages: turn(true) }, { ...p, messages: turn(false).slice(0, 8) })).toBeNull();
  });
});

describe("R06: edge cases that once confirmed full service", () => {
  const system = "Be brief.";

  it("a baseline with a zero-token prompt bounds nothing", () => {
    const p = prev("anthropic", claude, { model: claude, system: prose(80_000), messages: history(20) }, { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalPromptTokens: 0 });
    const d = diagnose("anthropic", claude, p, { model: claude, system: prose(80_000), messages: [summary()] }, usage(1, 20_000));
    expect(d.kind).not.toBe("COMPACTED");
  });

  it("a kept part within the floor is not served by one token", () => {
    const p = prev("anthropic", claude, { model: claude, system, messages: history(20) }, bigPrev);
    const d = diagnose("anthropic", claude, p, { model: claude, system, messages: [summary()] }, usage(1, 5_000));
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.summary).not.toMatch(/fully served from cache \(1 prompt tokens\)/);
  });

  it("server-defined tools give no byte bound: no confirmation, and no loss counted", () => {
    const tools = [{ type: "bash_20250124", name: "bash" }, { type: "text_editor_20250728", name: "str_replace_based_edit_tool" }];
    const body = (messages: unknown[]) => ({ model: claude, system: "You are a coding agent.", tools, messages });
    const p = prev("anthropic", claude, body(history(20)), usage(9_000, 10_000));
    const shape = detectCompaction("anthropic", JSON.parse(p.rawRequestBody), body([summary()]))!;
    expect(shape.keptTokenBound).toBeNull();
    const d = diagnose("anthropic", claude, p, body([summary()]), usage(120, 1_900));
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction?.prefixService).toBe("unknown");
    expect(d.wastedUsd).toBeNull();
  });

  it("an MCP server connector gives no byte bound, and a change to it changes the context", () => {
    const mcp = [{ type: "url", url: "https://mcp.example.com/sse", name: "example" }];
    const body = (messages: unknown[], servers = mcp) => ({ model: claude, system: prose(4_000), mcp_servers: servers, messages });
    const p = body(history(20));
    expect(detectCompaction("anthropic", p, body([summary()]))!.keptTokenBound).toBeNull();
    const other = [{ type: "url", url: "https://mcp.example.com/other", name: "example" }];
    expect(detectCompaction("anthropic", p, body([summary()], other))!.gaps).toContain("context_changed");
  });

  it("a Gemini file reference in the system instruction gives no byte bound", () => {
    const body = (contents: unknown[]) => ({ systemInstruction: { parts: [{ fileData: { fileUri: "gs://bucket/spec.pdf", mimeType: "application/pdf" } }] }, contents });
    const turns = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `step ${i}` }] }));
    const shape = detectCompaction("gemini", body(turns), body([{ role: "user", parts: [{ text: "<state_snapshot>done</state_snapshot>" }] }]))!;
    expect(shape.keptTokenBound).toBeNull();
  });

  it("tools add the provider's hidden tool-use framing to the bound", () => {
    const tools = [{ name: "shell", description: "Run.", input_schema: { type: "object" } }];
    const p = { model: claude, tools, messages: history(20) };
    const shape = detectCompaction("anthropic", p, { model: claude, tools, messages: [summary()] })!;
    expect(shape.keptTokenBound!).toBeGreaterThan(shape.keptPrefixBytes);
  });
});

describe("R12: inline media and documents give no byte bound for the new items", () => {
  const system = prose(80_000);
  const p = prev("anthropic", claude, { model: claude, system, messages: history(20) }, usage(110_000, 120_000));

  for (const [label, part] of [
    ["an Anthropic base64 document", { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQK" } }],
    ["an Anthropic base64 image", { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }],
    ["an OpenAI inline file", { type: "input_file", filename: "a.pdf", file_data: "data:application/pdf;base64,JVBERi0xLjQK" }],
    ["an OpenAI data: image URL", { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }],
    ["Gemini inline data", { inlineData: { mimeType: "application/pdf", data: "JVBERi0xLjQK" } }],
  ] as const) {
    it(`${label}: opaque, so a healthy compaction is never a proven shortfall`, () => {
      const restored = { role: "user", content: [{ type: "text", text: "Restored attachment:" }, part] };
      const curr = { model: claude, system, messages: [summary(), restored] };
      expect(detectCompaction("anthropic", JSON.parse(p.rawRequestBody), curr)!.opaqueNewContent).toBe(true);
      const d = diagnose("anthropic", claude, p, curr, usage(20_000, 22_400));
      expect(d.compaction?.evidenceGaps ?? []).not.toContain("prefix_not_served");
      expect(d.kind).not.toBe("HISTORY_MUTATED");
    });
  }
});
