import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { formatTurnLine } from "../src/launcher/hud.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";

const MODEL = "gpt-5.4";
const tools = [{ type: "function", name: "read", description: "Read a file", parameters: { type: "object" } }];
const usage = (read: number, total = 5_000): TokenUsage => ({
  inputTokens: total - read,
  cacheReadTokens: read,
  cacheWriteTokens: 0,
  outputTokens: 10,
  totalPromptTokens: total,
  usageAvailable: true,
  reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true },
});

function prev(body: Record<string, unknown>): TurnRecord {
  return {
    id: 1,
    sessionId: "s",
    turnIndex: 1,
    timestampMs: 1_000,
    requestStartedMs: 0,
    provider: "openai",
    endpoint: "/v1/responses",
    model: MODEL,
    statusCode: 200,
    latencyMs: 1,
    healed: false,
    healChanges: [],
    usage: usage(0),
    costUsd: 0,
    diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
    rawRequestBody: JSON.stringify(body),
    bodyStatus: "stored",
    responseId: "resp_1",
  };
}

function diagnose(prevBody: Record<string, unknown>, currBody: Record<string, unknown>, read = 0) {
  return diagnoseCacheBreak({
    provider: "openai",
    prevTurn: prev(prevBody),
    currBody: Buffer.from(JSON.stringify(currBody), "utf8"),
    currModel: MODEL,
    currTimestampMs: 20_000,
    currRequestStartMs: 19_000,
    currUsage: usage(read),
  });
}

describe("N03: Responses continuations with server-side history get no byte-level diagnosis", () => {
  const first = { model: MODEL, instructions: "You are a coding agent.", tools, input: "step one" };
  const next = { model: MODEL, instructions: "You are a coding agent.", tools, previous_response_id: "resp_1", input: [{ role: "user", content: "step two" }] };

  it("a miss on a continuation says the history is server-side, with no invented location", () => {
    const d = diagnose(first, next);
    expect(d.kind).toBe("UNKNOWN");
    expect(d.kind).not.toBe("HISTORY_MUTATED");
    expect(d.byteOffset).toBeNull();
    expect(d.jsonPath).toBeNull();
    expect(d.prevSnippet).toBe("");
    expect(d.locationUnavailable).toBe("server_side_history");
    expect(d.summary).toMatch(/server-side history, not comparable/);
    expect(d.wastedTokens).toBe(5_000);
  });

  it("a continuation after a continuation is treated the same way", () => {
    const d = diagnose(next, { ...next, previous_response_id: "resp_2", input: [{ role: "user", content: "step three" }] });
    expect(d.locationUnavailable).toBe("server_side_history");
    expect(d.byteOffset).toBeNull();
  });

  it("tool and instruction changes are still located: both requests send them", () => {
    const changed = diagnose(first, { ...next, tools: [{ ...tools[0], description: "Read any file" }] });
    expect(changed.kind).toBe("TOOL_MUTATED");
    expect(changed.locationUnavailable).toBeUndefined();
    const sys = diagnose(first, { ...next, instructions: "You are a coding agent. Now: 12:00" });
    expect(sys.kind).toBe("VOLATILE_SYSTEM");
  });

  it("a hit stays a hit, and the HUD names the reason", () => {
    expect(diagnose(first, next, 4_900).kind).toBe("NONE");
    const miss = diagnose(first, next);
    const line = formatTurnLine({ ...prev(next), turnIndex: 2, costStatus: "priced", diagnosis: miss });
    expect(line).toContain("server_side_history");
  });
});
