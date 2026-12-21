import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { findSectionBreak } from "../src/diff/sections.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Seventh review, N11: on a Responses continuation (`previous_response_id`) the provider keeps the
 * earlier input items, leading developer and system items included, and the request carries only
 * new ones. Comparing `input[0]` of the two requests set a developer item against a user item and
 * reported a volatile system prompt at `$.input[0].role`, hiding a real tool change. With a
 * continuation on either side only `instructions` and `tools` are compared.
 */

const MODEL = "gpt-5.4";
const toolA = { type: "function", name: "a", description: "Tool a", parameters: { type: "object" } };
const toolB = { type: "function", name: "b", description: "Tool b", parameters: { type: "object" } };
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
    id: 1, sessionId: "s", turnIndex: 1, timestampMs: 1_000, requestStartedMs: 0, provider: "openai", endpoint: "/v1/responses",
    model: MODEL, statusCode: 200, latencyMs: 1, healed: false, healChanges: [], usage: usage(0), costUsd: 0,
    diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
    rawRequestBody: JSON.stringify(body), bodyStatus: "stored", responseId: "resp_1",
  };
}

function diagnose(prevBody: Record<string, unknown>, currBody: Record<string, unknown>, read = 0) {
  return diagnoseCacheBreak({
    provider: "openai", prevTurn: prev(prevBody), currBody: Buffer.from(JSON.stringify(currBody), "utf8"),
    currModel: MODEL, currTimestampMs: 20_000, currRequestStartMs: 19_000, currUsage: usage(read),
  });
}
const sectionBreak = (p: Record<string, unknown>, c: Record<string, unknown>) =>
  findSectionBreak("openai", Buffer.from(JSON.stringify(p), "utf8"), Buffer.from(JSON.stringify(c), "utf8"));

const first = { model: MODEL, tools: [toolA, toolB], input: [{ role: "developer", content: "Rules" }, { role: "user", content: "Hi" }] };
const next = { model: MODEL, previous_response_id: "resp_1", tools: [toolA, toolB], input: [{ role: "user", content: "Next" }] };

describe("N11: a Responses continuation is compared on instructions and tools only", () => {
  it("the reviewer's request: reordered tools are a TOOL_REORDER, not a volatile system prompt at $.input[0].role", () => {
    const d = diagnose(first, { ...next, tools: [toolB, toolA] });
    expect(d.kind).toBe("TOOL_REORDER");
    expect(d.jsonPath).toMatch(/^\$\.tools/);
    expect(d.locationUnavailable).toBeUndefined();
  });

  it("unchanged tools: no system change is invented; the miss has no location (server-side history)", () => {
    const d = diagnose(first, next);
    expect(d.kind).toBe("UNKNOWN");
    expect(d.jsonPath).toBeNull();
    expect(d.byteOffset).toBeNull();
    expect(d.prevSnippet).toBe("");
    expect(d.currSnippet).toBe("");
    expect(d.locationUnavailable).toBe("server_side_history");
    expect(d.wastedTokens).toBe(5_000);
  });

  it("a leading system item only in the continuation is new input, not a changed system prompt", () => {
    const d = diagnose(first, { ...next, input: [{ role: "system", content: "Reminder" }, { role: "user", content: "Next" }] });
    expect(d.kind).toBe("UNKNOWN");
    expect(d.locationUnavailable).toBe("server_side_history");
  });

  it("the earlier request is the continuation: its input is not this request's history either", () => {
    const full = { model: MODEL, tools: [toolA, toolB], input: [{ role: "developer", content: "Rules" }, { role: "user", content: "Hi" }, { role: "user", content: "Next" }] };
    const d = diagnose(next, full);
    expect(d.kind).toBe("UNKNOWN");
    expect(d.jsonPath).toBeNull();
    expect(d.locationUnavailable).toBe("server_side_history");
    expect(diagnose(next, { ...full, tools: [toolB, toolA] }).kind).toBe("TOOL_REORDER");
  });

  it("instructions are sent in full on a continuation and are still compared", () => {
    const d = diagnose({ ...first, instructions: "Be brief." }, { ...next, instructions: "Be brief. Now: 12:00" });
    expect(d.kind).toBe("VOLATILE_SYSTEM");
    expect(d.jsonPath).toBe("$.instructions");
  });

  it("an empty previous_response_id is no continuation: leading developer items are compared as before", () => {
    const changed = { model: MODEL, previous_response_id: "", tools: [toolA, toolB], input: [{ role: "developer", content: "Other rules" }, { role: "user", content: "Hi" }] };
    const d = diagnose(first, changed);
    expect(d.kind).toBe("VOLATILE_SYSTEM");
    expect(d.jsonPath).toBe("$.input[0].content");
  });

  it("findSectionBreak: no section of a continuation's input is reported, and a healthy hit stays one", () => {
    const b = sectionBreak(first, next)!;
    expect(b.section).toBeNull();
    expect(b.jsonPath).toBeNull();
    expect(diagnose(first, next, 4_900).kind).toBe("NONE");
  });
});
