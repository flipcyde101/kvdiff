import { describe, it, expect } from "vitest";
import { cacheTtlPolicy, diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { KvStore } from "../src/store.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";

const MIN = 60_000;
const MODEL = "claude-sonnet-4-5";

function usage(cacheRead: number, total = 5_000): TokenUsage {
  return {
    inputTokens: total - cacheRead,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: 0,
    outputTokens: 10,
    totalPromptTokens: total,
    usageAvailable: true,
  };
}

function body(opts: { toolTtl?: "1h" | "5m"; msgTtl?: "1h" | "5m" | "none"; extra?: boolean }): Record<string, unknown> {
  const cc = (ttl: "1h" | "5m" | "none" | undefined) =>
    ttl === undefined || ttl === "none" ? {} : { cache_control: ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" } };
  const messages: Array<Record<string, unknown>> = [
    { role: "user", content: [{ type: "text", text: "first question", ...cc(opts.extra ? "none" : opts.msgTtl) }] },
  ];
  if (opts.extra) {
    messages.push({ role: "assistant", content: "answer" });
    messages.push({ role: "user", content: [{ type: "text", text: "follow-up", ...cc(opts.msgTtl) }] });
  }
  return {
    model: MODEL,
    tools: [{ name: "read", description: "Read a file", input_schema: { type: "object" }, ...cc(opts.toolTtl) }],
    system: "You are a coding agent.",
    messages,
  };
}

function prev(b: Record<string, unknown>, overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    id: 1,
    sessionId: "s",
    turnIndex: 1,
    timestampMs: 0,
    requestStartedMs: 0,
    provider: "anthropic",
    endpoint: "/v1/messages",
    model: MODEL,
    statusCode: 200,
    latencyMs: 1,
    healed: false,
    healChanges: [],
    // The baseline wrote its prefix and says which counters it reported: a cached prefix that can
    // expire (a baseline with no writes and no provenance is an uncertain expiry; see r2-ttl).
    usage: { ...usage(0), inputTokens: 1_000, cacheWriteTokens: 4_000, reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true } },
    costUsd: 0,
    diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
    rawRequestBody: JSON.stringify(b),
    bodyStatus: "stored",
    ...overrides,
  };
}

function diagnose(p: TurnRecord, curr: Record<string, unknown>, at: { start: number; end?: number }, u: TokenUsage) {
  return diagnoseCacheBreak({
    provider: "anthropic",
    prevTurn: p,
    currBody: Buffer.from(JSON.stringify(curr)),
    currModel: MODEL,
    currTimestampMs: at.end ?? at.start,
    currRequestStartMs: at.start,
    currUsage: u,
  });
}

describe("M12: TTL attribution uses the previous prefix's policy and request-start timing", () => {
  it("reports cacheTtlPolicy ranges, including mixed lifetimes", () => {
    expect(cacheTtlPolicy("anthropic", body({ msgTtl: "5m" }))).toEqual({ minMs: 5 * MIN, maxMs: 5 * MIN });
    expect(cacheTtlPolicy("anthropic", body({ toolTtl: "1h", msgTtl: "1h" }))).toEqual({ minMs: 60 * MIN, maxMs: 60 * MIN });
    expect(cacheTtlPolicy("anthropic", body({ toolTtl: "1h", msgTtl: "5m" }))).toEqual({ minMs: 5 * MIN, maxMs: 60 * MIN });
    expect(cacheTtlPolicy("local-openai", {})).toBeNull();
  });

  it("a 5-minute write followed 10 minutes later by a 1-hour request is an expiry", () => {
    const d = diagnose(prev(body({ msgTtl: "5m" })), body({ msgTtl: "1h", extra: true }), { start: 10 * MIN }, usage(0));
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.ttlUncertain).toBeFalsy();
    expect(d.summary).toMatch(/5m/);
  });

  it("measures from the previous request's start, not its completion", () => {
    // The previous request streamed for 4 minutes; 6 minutes passed between the two requests' starts.
    const p = prev(body({ msgTtl: "5m" }), { requestStartedMs: 0, timestampMs: 4 * MIN });
    const d = diagnose(p, body({ msgTtl: "5m", extra: true }), { start: 6 * MIN, end: 6.5 * MIN }, usage(0));
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.summary).toMatch(/360s/);
  });

  it("does not call a fresh prefix expired because the current request ended late", () => {
    const p = prev(body({ msgTtl: "5m" }), { requestStartedMs: 0, timestampMs: 1_000 });
    const d = diagnose(p, body({ msgTtl: "5m", extra: true }), { start: 2 * MIN, end: 9 * MIN }, usage(0));
    expect(d.kind).not.toBe("TTL_EXPIRED");
  });

  it("marks mixed 5m/1h lifetimes as uncertain when only the short-lived part can have expired", () => {
    const d = diagnose(
      prev(body({ toolTtl: "1h", msgTtl: "5m" })),
      body({ toolTtl: "1h", msgTtl: "5m", extra: true }),
      { start: 10 * MIN },
      usage(1_000)
    );
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.ttlUncertain).toBe(true);
    expect(d.summary).toMatch(/mix/i);
  });

  it("a gap past the longest lifetime is a certain expiry even with mixed breakpoints", () => {
    const d = diagnose(
      prev(body({ toolTtl: "1h", msgTtl: "5m" })),
      body({ toolTtl: "1h", msgTtl: "5m", extra: true }),
      { start: 70 * MIN },
      usage(0)
    );
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.ttlUncertain).toBeFalsy();
  });

  it("uses the stored policy when the baseline body is unavailable, and marks the expiry uncertain", () => {
    const p = prev(body({ msgTtl: "5m" }), { rawRequestBody: "", bodyStatus: "pruned", cacheTtl: { minMs: 5 * MIN, maxMs: 5 * MIN } });
    const d = diagnose(p, body({ msgTtl: "1h", extra: true }), { start: 10 * MIN }, usage(0));
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.ttlUncertain).toBe(true);
    expect(d.locationUnavailable).toBe("pruned");
    expect(d.byteOffset).toBeNull();
  });

  it("persists each turn's TTL policy", () => {
    const store = new KvStore(":memory:");
    const p = prev(body({ toolTtl: "1h", msgTtl: "5m" }));
    const { id: _id, cacheTtl: _c, bodyStatus: _b, ...turn } = p;
    store.recordTurn(turn);
    expect(store.getSessionTurns("s")[0].cacheTtl).toEqual({ minMs: 5 * MIN, maxMs: 60 * MIN });
    store.close();
  });
});
