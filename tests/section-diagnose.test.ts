import { describe, it, expect } from "vitest";
import { diagnoseCacheBreak, cacheTtlMs, formatSeconds } from "../src/diff/diagnose.js";
import { findSectionBreak, locateValueSpan, firstStructuralDiff, formatJsonPath } from "../src/diff/sections.js";
import { parseOpenAiUsage } from "../src/providers/openai.js";
import { formatTurnLine, formatExitSummary } from "../src/launcher/hud.js";
import { KvStore } from "../src/store.js";
import type { ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";

const T0 = 1_700_000_000_000;

function usage(total: number, read: number, extra: Partial<TokenUsage> = {}): TokenUsage {
  return { inputTokens: total - read, cacheReadTokens: read, cacheWriteTokens: 0, outputTokens: 10, totalPromptTokens: total, ...extra };
}

function prevTurn(provider: ProviderKind, body: unknown, model: string, total: number, overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    id: 1,
    sessionId: "s",
    turnIndex: 1,
    timestampMs: T0,
    provider,
    endpoint: "/x",
    model,
    statusCode: 200,
    latencyMs: 100,
    healed: false,
    healChanges: [],
    usage: usage(total, 0),
    costUsd: 0,
    diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
    rawRequestBody: typeof body === "string" ? body : JSON.stringify(body),
    ...overrides,
  };
}

/** Serialize with a chosen key order, like different SDKs do. */
function ordered(obj: Record<string, unknown>, keys: string[]): string {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (k in obj) out[k] = obj[k];
  for (const k of Object.keys(obj)) if (!(k in out)) out[k] = obj[k];
  return JSON.stringify(out);
}

function run(provider: ProviderKind, model: string, prev: string, curr: string, u: TokenUsage, prevTotal = 2_000, gapMs = 10_000) {
  return diagnoseCacheBreak({
    provider,
    prevTurn: prevTurn(provider, prev, model, prevTotal),
    currBody: Buffer.from(curr, "utf8"),
    currModel: model,
    currTimestampMs: T0 + gapMs,
    currUsage: u,
  });
}

const LONG_RULES = Array.from({ length: 30 }, (_, i) => `Rule ${i + 1}: keep diffs small.`).join("\n");

// ---------------------------------------------------------------------------
// Anthropic: render order tools -> system -> messages
// ---------------------------------------------------------------------------
describe("Anthropic: break is found regardless of JSON key order", () => {
  const MODEL = "claude-sonnet-4-5";
  const tools = [
    { name: "read_file", description: "Read.", input_schema: { type: "object" } },
    { name: "run_tests", description: "Test.", input_schema: { type: "object" } },
  ];
  const sys = (clock: string) => `Current time: ${clock}\n${LONG_RULES}`;
  const msgs = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }));

  for (const order of [
    ["model", "system", "tools", "messages"],
    ["messages", "model", "system", "tools"], // Python SDK style: messages first
  ]) {
    const label = order[0] === "messages" ? "messages-first" : "system-first";

    it(`${label}: timestamp in system is VOLATILE_SYSTEM at $.system with the exact byte`, () => {
      const prev = ordered({ model: MODEL, system: sys("10:00"), tools, messages: msgs(3) }, order);
      const curr = ordered({ model: MODEL, system: sys("10:01"), tools, messages: msgs(5) }, order);
      const d = run("anthropic", MODEL, prev, curr, usage(2_100, 0, { cacheWriteTokens: 2_000, inputTokens: 100 }));
      expect(d.kind).toBe("VOLATILE_SYSTEM");
      expect(d.jsonPath).toBe("$.system");
      const buf = Buffer.from(curr, "utf8");
      // The byte offset lands on the changed minute digit.
      expect(buf.subarray(d.byteOffset!, d.byteOffset! + 1).toString()).toBe("1");
      expect(buf.subarray(d.byteOffset! - 4, d.byteOffset!).toString()).toBe("10:0");
      expect(d.currSnippet).toContain("10:01");
      expect(d.prevSnippet).toContain("10:00");
    });

    it(`${label}: reordered tools is TOOL_REORDER at $.tools[0].name`, () => {
      const prev = ordered({ model: MODEL, system: sys("10:00"), tools, messages: msgs(3) }, order);
      const curr = ordered({ model: MODEL, system: sys("10:00"), tools: [tools[1], tools[0]], messages: msgs(5) }, order);
      const d = run("anthropic", MODEL, prev, curr, usage(2_100, 0));
      expect(d.kind).toBe("TOOL_REORDER");
      expect(d.jsonPath).toBe("$.tools[0].name");
      expect(Buffer.from(curr).subarray(d.byteOffset! - 2, d.byteOffset! + 2).toString()).toBe("\"run");
    });

    it(`${label}: tools render before system, so a tool change wins over a later system change`, () => {
      const prev = ordered({ model: MODEL, system: sys("10:00"), tools, messages: msgs(3) }, order);
      const curr = ordered({ model: MODEL, system: sys("10:01"), tools: [tools[1], tools[0]], messages: msgs(5) }, order);
      const d = run("anthropic", MODEL, prev, curr, usage(2_100, 0));
      expect(d.kind).toBe("TOOL_REORDER");
    });

    it(`${label}: a moved cache_control breakpoint is not a break`, () => {
      const withBp = (n: number) =>
        msgs(n).map((m, i) => (i === n - 1 ? { ...m, content: [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }] } : { ...m, content: [{ type: "text", text: m.content }] }));
      const prev = ordered({ model: MODEL, system: sys("10:00"), tools, messages: withBp(3) }, order);
      const curr = ordered({ model: MODEL, system: sys("10:00"), tools, messages: withBp(5) }, order);
      const located = findSectionBreak("anthropic", Buffer.from(prev), Buffer.from(curr));
      expect(located?.section).toBeNull();
      expect(located?.appendOnly).toBe(true);
      expect(located?.jsonPath).toBe("$.messages[3]");
    });

    it(`${label}: an edited earlier message is HISTORY_MUTATED`, () => {
      const prevMsgs = msgs(3);
      const currMsgs = msgs(5);
      currMsgs[1] = { role: "assistant", content: "rewritten" };
      const prev = ordered({ model: MODEL, system: sys("10:00"), tools, messages: prevMsgs }, order);
      const curr = ordered({ model: MODEL, system: sys("10:00"), tools, messages: currMsgs }, order);
      const d = run("anthropic", MODEL, prev, curr, usage(2_100, 0));
      expect(d.kind).toBe("HISTORY_MUTATED");
      expect(d.jsonPath).toBe("$.messages[1].content");
    });
  }

  it("a truncated (compacted) conversation is HISTORY_MUTATED at the first missing message", () => {
    const prev = JSON.stringify({ model: MODEL, system: sys("10:00"), messages: msgs(5) });
    const curr = JSON.stringify({ model: MODEL, system: sys("10:00"), messages: msgs(3) });
    const d = run("anthropic", MODEL, prev, curr, usage(1_500, 0));
    expect(d.kind).toBe("HISTORY_MUTATED");
    expect(d.jsonPath).toBe("$.messages[3]");
  });
});

// ---------------------------------------------------------------------------
// OpenAI chat / llama.cpp: system message -> tools -> rest of messages
// ---------------------------------------------------------------------------
describe("OpenAI-compatible chat: break is found regardless of JSON key order", () => {
  const MODEL = "qwen2.5-coder-1.5b";
  const tool = (name: string) => ({ type: "function", function: { name, description: `${name} tool`, parameters: { type: "object" } } });
  const tools = [tool("read_file"), tool("search_code"), tool("run_tests")];
  const reordered = [tools[2], tools[0], tools[1]];
  const sys = (clock: string) => ({ role: "system", content: `Current time: ${clock}\n${LONG_RULES}` });
  const turns = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}` }));

  for (const provider of ["openai", "local-openai"] as const) {
    for (const order of [
      ["model", "tools", "messages"],
      ["messages", "model", "tools"], // OpenAI Python SDK style
    ]) {
      const label = `${provider} ${order[0] === "messages" ? "messages-first" : "tools-first"}`;

      it(`${label}: changed system prompt is VOLATILE_SYSTEM at $.messages[0].content`, () => {
        const prev = ordered({ model: MODEL, tools, messages: [sys("10:00"), ...turns(3)] }, order);
        const curr = ordered({ model: MODEL, tools, messages: [sys("10:01"), ...turns(5)] }, order);
        const d = run(provider, MODEL, prev, curr, usage(2_755, 22), 2_700);
        expect(d.kind).toBe("VOLATILE_SYSTEM");
        expect(d.jsonPath).toBe("$.messages[0].content");
        expect(Buffer.from(curr).subarray(d.byteOffset! - 4, d.byteOffset! + 1).toString()).toBe("10:01");
      });

      it(`${label}: reordered tools is TOOL_REORDER at $.tools[0].function.name`, () => {
        const prev = ordered({ model: MODEL, tools, messages: [sys("10:00"), ...turns(3)] }, order);
        const curr = ordered({ model: MODEL, tools: reordered, messages: [sys("10:00"), ...turns(5)] }, order);
        const d = run(provider, MODEL, prev, curr, usage(2_755, 0), 2_700);
        expect(d.kind).toBe("TOOL_REORDER");
        expect(d.jsonPath).toBe("$.tools[0].function.name");
      });

      it(`${label}: the system message renders before tools, so it wins when both change`, () => {
        const prev = ordered({ model: MODEL, tools, messages: [sys("10:00"), ...turns(3)] }, order);
        const curr = ordered({ model: MODEL, tools: reordered, messages: [sys("10:01"), ...turns(5)] }, order);
        const d = run(provider, MODEL, prev, curr, usage(2_755, 0), 2_700);
        expect(d.kind).toBe("VOLATILE_SYSTEM");
      });
    }
  }

  it("without a system message, tools render first", () => {
    const prev = JSON.stringify({ messages: turns(3), tools });
    const curr = JSON.stringify({ messages: turns(5), tools: reordered });
    const d = run("openai", "gpt-5", prev, curr, usage(3_000, 0), 2_900);
    expect(d.kind).toBe("TOOL_REORDER");
  });

  it("a mutated user message (not the system role) is HISTORY_MUTATED, not VOLATILE_SYSTEM", () => {
    const prev = JSON.stringify({ messages: turns(3) });
    const curr = JSON.stringify({ messages: [{ role: "user", content: "changed" }, ...turns(4).slice(1)] });
    const d = run("openai", "gpt-5", prev, curr, usage(3_000, 0), 2_900);
    expect(d.kind).toBe("HISTORY_MUTATED");
    expect(d.jsonPath).toBe("$.messages[0].content");
  });

  it("Responses API with previous_response_id does not compare input history", () => {
    const prev = JSON.stringify({ model: "gpt-5", instructions: "be brief", input: [{ role: "user", content: "a" }], previous_response_id: "resp_1" });
    const curr = JSON.stringify({ model: "gpt-5", instructions: "be brief", input: [{ role: "user", content: "b" }], previous_response_id: "resp_2" });
    const located = findSectionBreak("openai", Buffer.from(prev), Buffer.from(curr));
    expect(located?.section).toBeNull();
  });

  it("Responses API: changed instructions is VOLATILE_SYSTEM even when input comes first", () => {
    const prev = JSON.stringify({ input: [{ role: "user", content: "a" }], model: "gpt-5", instructions: "date 1" });
    const curr = JSON.stringify({ input: [{ role: "user", content: "a" }, { role: "user", content: "b" }], model: "gpt-5", instructions: "date 2" });
    const d = run("openai", "gpt-5", prev, curr, usage(3_000, 0), 2_900);
    expect(d.kind).toBe("VOLATILE_SYSTEM");
    expect(d.jsonPath).toBe("$.instructions");
  });

  it("llama.cpp /completion prompt string: appended text is not a break, an edit is", () => {
    const base = `${LONG_RULES}\nUser: hi\n`;
    const appended = findSectionBreak("local-openai", Buffer.from(JSON.stringify({ prompt: base })), Buffer.from(JSON.stringify({ prompt: `${base}Assistant: ok\n` })));
    expect(appended?.section).toBeNull();
    const edited = findSectionBreak("local-openai", Buffer.from(JSON.stringify({ prompt: base })), Buffer.from(JSON.stringify({ prompt: base.replace("Rule 3", "Rule X") })));
    expect(edited?.section).toBe("history");
    expect(edited?.jsonPath).toBe("$.prompt");
  });
});

// ---------------------------------------------------------------------------
// Gemini: systemInstruction -> tools -> contents
// ---------------------------------------------------------------------------
describe("Gemini: break is found regardless of JSON key order", () => {
  const MODEL = "gemini-2.5-pro";
  const decl = (name: string) => ({ name, description: `${name} tool`, parameters: { type: "object" } });
  const tools = [{ functionDeclarations: [decl("a_tool"), decl("b_tool")] }];
  const reordered = [{ functionDeclarations: [decl("b_tool"), decl("a_tool")] }];
  const sys = (v: string) => ({ parts: [{ text: `Session ${v}\n${LONG_RULES}` }] });
  const contents = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "model" : "user", parts: [{ text: `c${i}` }] }));

  for (const order of [
    ["systemInstruction", "tools", "contents"],
    ["contents", "tools", "systemInstruction"],
  ]) {
    const label = order[0] === "contents" ? "contents-first" : "system-first";

    it(`${label}: changed systemInstruction is VOLATILE_SYSTEM`, () => {
      const prev = ordered({ systemInstruction: sys("1"), tools, contents: contents(3) }, order);
      const curr = ordered({ systemInstruction: sys("2"), tools, contents: contents(5) }, order);
      const d = run("gemini", MODEL, prev, curr, usage(4_000, 0), 3_900);
      expect(d.kind).toBe("VOLATILE_SYSTEM");
      expect(d.jsonPath).toBe("$.systemInstruction.parts[0].text");
    });

    it(`${label}: reordered function declarations is TOOL_REORDER`, () => {
      const prev = ordered({ systemInstruction: sys("1"), tools, contents: contents(3) }, order);
      const curr = ordered({ systemInstruction: sys("1"), tools: reordered, contents: contents(5) }, order);
      const d = run("gemini", MODEL, prev, curr, usage(4_000, 0), 3_900);
      expect(d.kind).toBe("TOOL_REORDER");
      expect(d.jsonPath).toBe("$.tools[0].functionDeclarations[0].name");
    });
  }
});

// ---------------------------------------------------------------------------
// Partial misses, local waste, TTL, hybrid models
// ---------------------------------------------------------------------------
describe("partial misses and local re-read cost", () => {
  const MODEL = "qwen2.5-coder-1.5b";
  const tool = (name: string) => ({ type: "function", function: { name, description: `${name} ${LONG_RULES}`, parameters: { type: "object" } } });
  const tools = [tool("read_file"), tool("search_code"), tool("run_tests")];
  const sys = { role: "system", content: `Static system\n${LONG_RULES}` };
  const turns = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}` }));

  it("flags a dense-model reorder that re-read 382 tokens instead of calling it a healthy 86% hit", () => {
    const prev = JSON.stringify({ model: MODEL, tools, messages: [sys, ...turns(3)] });
    const curr = JSON.stringify({ model: MODEL, tools: [tools[1], tools[0], tools[2]], messages: [sys, ...turns(5)] });
    const d = run("local-openai", MODEL, prev, curr, usage(2_752, 2_370, { promptEvalTokens: 382, promptMs: 2_300 }), 2_752);
    expect(d.kind).toBe("TOOL_REORDER");
    expect(d.summary).toMatch(/^Partial hit:/);
    expect(d.wastedTokens).toBe(382);
    expect(d.wastedMs).toBe(2_300);
    expect(d.summary).toContain("Re-read 382 of 2,752 previously cached tokens (2.3 s)");
    expect(d.wastedUsd).toBe(0);
  });

  it("keeps a normal append healthy when only a few tokens are lost", () => {
    const prev = JSON.stringify({ model: MODEL, tools, messages: [sys, ...turns(3)] });
    const curr = JSON.stringify({ model: MODEL, tools, messages: [sys, ...turns(5)] });
    const d = run("local-openai", MODEL, prev, curr, usage(2_737, 2_717, { promptEvalTokens: 20, promptMs: 270 }), 2_720);
    expect(d.kind).toBe("NONE");
    expect(d.wastedTokens).toBe(0);
    expect(d.summary).toContain("Reused 2,717 of 2,737 prompt tokens");
  });

  it("tolerates OpenAI 128-token cache granularity but flags larger losses", () => {
    // gpt-5.1 is on the 2026-12-20 OpenAI rate card ($1.25 input, $0.125 cached); bare gpt-5 is not.
    const prev = JSON.stringify({ model: "gpt-5.1", messages: turns(3) });
    const curr = JSON.stringify({ model: "gpt-5.1", messages: turns(5) });
    expect(run("openai", "gpt-5.1", prev, curr, usage(5_200, 4_992), 5_100).kind).toBe("NONE");
    const flagged = run("openai", "gpt-5.1", prev, curr, usage(5_200, 3_840), 5_100);
    expect(flagged.kind).toBe("UNKNOWN");
    expect(flagged.summary).toContain("prompt_cache_key");
    expect(flagged.wastedTokens).toBe(1_260);
    // 1,260 missed tokens x ($1.25 - $0.125) / 1M
    expect(flagged.wastedUsd).toBeCloseTo(0.0014175, 10);
  });

  it("marks a hybrid-model full re-read when cache_n drops to 0 after a mid-prompt change", () => {
    const prev = JSON.stringify({ model: "qwen3.5-9b", tools, messages: [sys, ...turns(3)] });
    const curr = JSON.stringify({ model: "qwen3.5-9b", tools: [tools[1], tools[0], tools[2]], messages: [sys, ...turns(5)] });
    const d = run("local-openai", "qwen3.5-9b", prev, curr, usage(1_542, 0, { promptEvalTokens: 1_542, promptMs: 46_200 }), 1_521);
    expect(d.kind).toBe("TOOL_REORDER");
    expect(d.fullReprocess).toBe(true);
    expect(d.summary).toMatch(/hybrid or recurrent-attention/);
    expect(d.wastedTokens).toBe(1_521);
    expect(d.wastedMs).toBe(45_571);
  });

  it("does not claim hybrid behavior when a dense model kept some tokens", () => {
    const prev = JSON.stringify({ model: MODEL, tools, messages: [sys, ...turns(3)] });
    const curr = JSON.stringify({ model: MODEL, tools: [tools[1], tools[0], tools[2]], messages: [sys, ...turns(5)] });
    const d = run("local-openai", MODEL, prev, curr, usage(2_755, 22, { promptEvalTokens: 2_733, promptMs: 16_400 }), 2_737);
    expect(d.fullReprocess).toBeUndefined();
    // Keeping 22 of 2,737 tokens is a miss, not a "partial hit".
    expect(d.summary).not.toMatch(/^Partial/);
  });

  it("does not claim hybrid behavior when the change is at the very start of the prompt", () => {
    const prev = JSON.stringify({ model: MODEL, messages: [{ role: "system", content: `A ${LONG_RULES}` }, ...turns(1)] });
    const curr = JSON.stringify({ model: MODEL, messages: [{ role: "system", content: `B ${LONG_RULES}` }, ...turns(3)] });
    const d = run("local-openai", MODEL, prev, curr, usage(900, 0), 880);
    expect(d.kind).toBe("VOLATILE_SYSTEM");
    expect(d.fullReprocess).toBeUndefined();
  });
});

describe("provider-specific cache lifetime", () => {
  const turns = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}` }));
  const prev = JSON.stringify({ model: "m", messages: turns(3) });
  const curr = JSON.stringify({ model: "m", messages: turns(5) });

  it("local servers have no TTL: a miss after a long pause is SLOT_EVICTED", () => {
    const d = run("local-openai", "m", prev, curr, usage(2_000, 0), 1_900, 30 * 60_000);
    expect(d.kind).toBe("SLOT_EVICTED");
    expect(d.summary).toContain("no TTL");
    expect(cacheTtlMs("local-openai", null)).toBeNull();
  });

  it("Anthropic uses 5 minutes by default and 1 hour when cache_control asks for it", () => {
    const cc = { cache_control: { type: "ephemeral" } };
    const prev5m = JSON.stringify({ model: "m", ...cc, messages: turns(3) });
    const curr5m = JSON.stringify({ model: "m", ...cc, messages: turns(5) });
    expect(run("anthropic", "m", prev5m, curr5m, usage(2_000, 0), 1_900, 6 * 60_000).kind).toBe("TTL_EXPIRED");
    // Without any breakpoint Anthropic caches nothing, so nothing can expire (M12).
    expect(run("anthropic", "m", prev, curr, usage(2_000, 0), 1_900, 6 * 60_000).kind).not.toBe("TTL_EXPIRED");
    const prev1h = JSON.stringify({ model: "m", system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }], messages: turns(3) });
    const curr1h = JSON.stringify({ model: "m", system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }], messages: turns(5) });
    const d = run("anthropic", "m", prev1h, curr1h, usage(2_000, 0), 1_900, 6 * 60_000);
    expect(d.kind).toBe("LOOKBACK_MISS");
    expect(run("anthropic", "m", prev1h, curr1h, usage(2_000, 0), 1_900, 61 * 60_000).kind).toBe("TTL_EXPIRED");
  });

  it("OpenAI extended retention (24h) is not reported as an expired TTL after 10 minutes", () => {
    const p = JSON.stringify({ model: "gpt-5", prompt_cache_retention: "24h", messages: turns(3) });
    const c = JSON.stringify({ model: "gpt-5", prompt_cache_retention: "24h", messages: turns(5) });
    expect(run("openai", "gpt-5", p, c, usage(2_000, 0), 1_900, 10 * 60_000).kind).toBe("UNKNOWN");
    expect(run("openai", "gpt-5", prev, curr, usage(2_000, 0), 1_900, 10 * 60_000).kind).toBe("TTL_EXPIRED");
  });
});

describe("section helpers", () => {
  it("locates exact value spans in raw JSON with whitespace", () => {
    const raw = Buffer.from('{ "a" : [ 1 , { "b" : "x\\"y" } ] , "c":true }');
    const span = locateValueSpan(raw, ["a", 1, "b"])!;
    expect(raw.subarray(span.start, span.end).toString()).toBe('"x\\"y"');
    expect(locateValueSpan(raw, ["missing"])).toBeNull();
    expect(locateValueSpan(raw, ["a", 5])).toBeNull();
  });

  it("reports key-order changes at the object, and formats JSONPath like the byte walker", () => {
    expect(firstStructuralDiff({ a: 1, b: 2 }, { b: 2, a: 1 }, new Set())).toEqual([]);
    expect(firstStructuralDiff({ a: [1, 2] }, { a: [1, 2, 3] }, new Set())).toEqual(["a", 2]);
    expect(formatJsonPath(["tools", 0, "function", "name"])).toBe("$.tools[0].function.name");
    expect(formatJsonPath(["x-y"])).toBe('$["x-y"]');
  });

  it("falls back to the raw byte diff for non-JSON bodies", () => {
    expect(findSectionBreak("openai", Buffer.from("not json"), Buffer.from("not json 2"))).toBeNull();
    const d = run("openai", "gpt-5", "not json", "not jsoX", usage(2_000, 0), 1_900);
    expect(d.byteOffset).toBe(7);
  });
});

describe("llama.cpp timings and display", () => {
  it("parses prompt_ms and prompt_n from llama.cpp timings, plain and streamed", () => {
    const plain = parseOpenAiUsage({ usage: { prompt_tokens: 1_583, completion_tokens: 8 }, timings: { cache_n: 0, prompt_n: 1_583, prompt_ms: 51_012.4 } });
    expect(plain.promptMs).toBeCloseTo(51_012.4);
    expect(plain.promptEvalTokens).toBe(1_583);
    expect(plain.cacheReadTokens).toBe(0);
    const streamed = parseOpenAiUsage([{ choices: [] }, { timings: { cache_n: 2_717, prompt_n: 20, prompt_ms: 270 } }]);
    expect(streamed.totalPromptTokens).toBe(2_737);
    expect(streamed.promptMs).toBe(270);
    const cloud = parseOpenAiUsage({ usage: { prompt_tokens: 10 } });
    expect(cloud.promptMs).toBeUndefined();
  });

  function turnWith(diag: Partial<TurnRecord["diagnosis"]>, idx = 2): TurnRecord {
    const t = prevTurn("local-openai", "{}", "qwen3.5-9b", 1_583);
    return { ...t, turnIndex: idx, diagnosis: { ...t.diagnosis, kind: "VOLATILE_SYSTEM", jsonPath: "$.messages[0].content", byteOffset: 30, cacheHitRate: 0, wastedTokens: 1_583, wastedMs: 51_000, fullReprocess: true, ...diag } };
  }

  it("shows re-read tokens and seconds instead of a bare $0.0000 for local turns", () => {
    const line = formatTurnLine(turnWith({}));
    expect(line).toContain("$0.0000");
    expect(line).toContain("re-read 1,583 tok (51 s)");
    expect(line).toContain("VOLATILE_SYSTEM at $.messages[0].content");
    expect(line).toContain("hybrid");
    const summary = formatExitSummary([turnWith({ kind: "FIRST_TURN", wastedTokens: 0, wastedMs: null, fullReprocess: undefined }, 1), turnWith({})], "http://127.0.0.1:1");
    expect(summary).toContain("Re-read after cache breaks: 1,583 tokens (51 s of prompt processing)");
    expect(summary).toContain("Worst break: Turn #2 (VOLATILE_SYSTEM)");
  });

  it("aggregates re-read tokens and time per session in the store", () => {
    const store = new KvStore(":memory:");
    const t = turnWith({});
    const { id: _id, ...rest } = t;
    store.recordTurn({ ...rest, sessionId: "local" });
    store.recordTurn({ ...rest, sessionId: "local", turnIndex: 3, diagnosis: { ...rest.diagnosis, wastedTokens: 417, wastedMs: 1_000 } });
    // Rows written by 0.1.1 have no wastedTokens field.
    store.recordTurn({ ...rest, sessionId: "local", turnIndex: 4, diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 1 } });
    const s = store.listSessions().find((x) => x.id === "local")!;
    expect(s.totalWastedTokens).toBe(2_000);
    expect(s.totalWastedMs).toBe(52_000);
    store.close();
  });
});

describe("fallbacks and formatting boundaries", () => {
  it("raw fallback: an appended non-JSON body is not a break, a mid-body edit is", () => {
    const appended = run("local-openai", "m", "plain text prompt", "plain text prompt and more", usage(2_000, 0), 1_900);
    expect(appended.kind).toBe("SLOT_EVICTED");
    const identical = run("local-openai", "m", "plain text prompt", "plain text prompt", usage(2_000, 0), 1_900);
    expect(identical.kind).toBe("SLOT_EVICTED");
    expect(identical.byteOffset).toBeNull();
    const edited = run("local-openai", "m", "plain text prompt", "plain TEXT prompt", usage(2_000, 0), 1_900);
    expect(edited.kind).toBe("HISTORY_MUTATED");
    expect(edited.byteOffset).toBe(6);
    expect(edited.jsonPath).not.toBeNull();
  });

  it("sums input, cache read and cache write when the provider gives no prompt total", () => {
    const turns = JSON.stringify({ model: "m", messages: [{ role: "user", content: "a" }] });
    const next = JSON.stringify({ model: "m", messages: [{ role: "user", content: "a" }, { role: "user", content: "b" }] });
    const d = run("anthropic", "m", turns, next, { inputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 1_000, outputTokens: 5, totalPromptTokens: 0 }, 2_000);
    expect(d.wastedTokens).toBe(2_000);
  });

  it("uses all three usage fields in that sum", () => {
    const a = JSON.stringify({ model: "m", messages: [{ role: "user", content: "a" }] });
    const b = JSON.stringify({ model: "m", messages: [{ role: "user", content: "a" }, { role: "user", content: "b" }] });
    const d = run("anthropic", "m", a, b, { inputTokens: 500, cacheReadTokens: 600, cacheWriteTokens: 400, outputTokens: 5, totalPromptTokens: 0 }, 2_000);
    expect(d.wastedTokens).toBe(900);
  });

  it("formats seconds and TTLs at their boundaries", () => {
    expect(formatSeconds(10_000)).toBe("10 s");
    expect(formatSeconds(9_999)).toBe("10.0 s");
    const prev1h = JSON.stringify({ model: "m", system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }], messages: [] });
    const d = run("anthropic", "m", prev1h, prev1h, usage(2_000, 0), 1_900, 61 * 60_000);
    expect(d.summary).toContain("(>1h anthropic cache TTL of the previous prefix)");
    const auto = JSON.stringify({ cache_control: { type: "ephemeral" }, messages: [] });
    const d5 = run("anthropic", "m", auto, auto, usage(2_000, 0), 1_900, 6 * 60_000);
    expect(d5.summary).toContain("(>5m anthropic cache TTL of the previous prefix)");
  });
});
