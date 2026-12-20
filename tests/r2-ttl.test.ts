import { afterEach, describe, expect, it } from "vitest";
import { cacheTtlPolicy, diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { KvStore } from "../src/store.js";
import type { ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";

const MIN = 60_000;
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const usage = (read: number, write = 0, total = 5_000): TokenUsage => ({
  inputTokens: total - read - write,
  cacheReadTokens: read,
  cacheWriteTokens: write,
  outputTokens: 10,
  totalPromptTokens: total,
  usageAvailable: true,
  reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true },
});

function prev(provider: ProviderKind, model: string, body: Record<string, unknown>, overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    id: 1,
    sessionId: "s",
    turnIndex: 1,
    timestampMs: 2_000,
    requestStartedMs: 0,
    provider,
    endpoint: "/v1/messages",
    model,
    statusCode: 200,
    latencyMs: 2_000,
    healed: false,
    healChanges: [],
    usage: usage(0, 4_000),
    costUsd: 0,
    diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
    rawRequestBody: JSON.stringify(body),
    bodyStatus: "stored",
    ...overrides,
  };
}

const CLAUDE = "claude-sonnet-4-5";
const withBreakpoint = (extra = false) => ({
  model: CLAUDE,
  system: "You are a coding agent.",
  messages: [
    { role: "user", content: [{ type: "text", text: "first question", cache_control: { type: "ephemeral" } }] },
    ...(extra ? [{ role: "assistant", content: "answer" }, { role: "user", content: "follow-up" }] : []),
  ],
});
const noBreakpoint = (extra = false) => ({
  model: CLAUDE,
  system: "You are a coding agent.",
  messages: [{ role: "user", content: "first question" }, ...(extra ? [{ role: "assistant", content: "answer" }, { role: "user", content: "follow-up" }] : [])],
});

function diagnose(p: TurnRecord, currBody: Record<string, unknown>, atMs: number, read = 0) {
  return diagnoseCacheBreak({
    provider: p.provider,
    prevTurn: p,
    currBody: Buffer.from(JSON.stringify(currBody), "utf8"),
    currModel: p.model,
    currTimestampMs: atMs + 1_000,
    currRequestStartMs: atMs,
    currUsage: usage(read, 0),
  });
}

describe("M12: TTL attribution needs a prefix that was cached and a known start", () => {
  it("an Anthropic request without breakpoints writes no cache, so it has no TTL policy", () => {
    expect(cacheTtlPolicy("anthropic", noBreakpoint())).toBeNull();
    // An unknown body still falls back to the default lifetime.
    expect(cacheTtlPolicy("anthropic", null)).toEqual({ minMs: 5 * MIN, maxMs: 5 * MIN });
    const d = diagnose(prev("anthropic", CLAUDE, noBreakpoint(), { usage: usage(0, 0) }), noBreakpoint(true), 10 * MIN);
    expect(d.kind).not.toBe("TTL_EXPIRED");
  });

  it("the no-breakpoint policy survives pruning the body", () => {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const saved = store.recordTurn({ ...prev("anthropic", CLAUDE, noBreakpoint()), usage: usage(0, 0) });
    expect(saved.cacheTtl).toBeNull();
    store.pruneBodies({ keepPerSession: 0 });
    const [t] = store.getSessionTurns("s");
    expect(t.rawRequestBody).toBe("");
    expect(t.cacheTtl).toBeNull();
  });

  it("an Anthropic baseline that neither read nor wrote cache cannot have expired", () => {
    const d = diagnose(prev("anthropic", CLAUDE, withBreakpoint(), { usage: usage(0, 0) }), withBreakpoint(true), 10 * MIN);
    expect(d.kind).not.toBe("TTL_EXPIRED");
  });

  it("an implicit-cache baseline that reported no reads gives only an uncertain expiry", () => {
    const body = { model: "gpt-5.4", messages: [{ role: "user", content: "x".repeat(5_000) }] };
    const p = prev("openai", "gpt-5.4", body, { usage: usage(0, 0), endpoint: "/v1/chat/completions" });
    const d = diagnose(p, { ...body, messages: [...body.messages, { role: "assistant", content: "a" }, { role: "user", content: "b" }] }, 10 * MIN);
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.ttlUncertain).toBe(true);
  });

  it("a baseline without a recorded request start estimates it and marks the expiry uncertain", () => {
    const p = prev("anthropic", CLAUDE, withBreakpoint(), { requestStartedMs: undefined, timestampMs: 2 * MIN, latencyMs: 90_000 });
    const d = diagnose(p, withBreakpoint(true), 6.8 * MIN);
    // Start estimated at 0.5 min (completion 2 min minus 1.5 min latency): 6.3 min elapsed, past 5 min.
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.ttlUncertain).toBe(true);
    expect(d.summary).toMatch(/estimated/);
  });

  it("a recorded start keeps a certain expiry", () => {
    const d = diagnose(prev("anthropic", CLAUDE, withBreakpoint()), withBreakpoint(true), 10 * MIN);
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.ttlUncertain).toBeUndefined();
  });
});

describe("M12 (third review): no definite expiry without the facts behind it", () => {
  const legacyUsage = (read: number, write: number): TokenUsage => {
    const u = usage(read, write);
    delete u.reported;
    return u;
  };

  it("an Anthropic baseline with zero reads and writes and no recorded counter provenance is an uncertain expiry", () => {
    const p = prev("anthropic", CLAUDE, withBreakpoint(), { usage: legacyUsage(0, 0) });
    const d = diagnose(p, withBreakpoint(true), 10 * MIN);
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.ttlUncertain).toBe(true);
    expect(d.summary).toMatch(/uncertain/i);
  });

  it("a missing current request start makes the gap an estimate", () => {
    const p = prev("anthropic", CLAUDE, withBreakpoint());
    const d = diagnoseCacheBreak({
      provider: "anthropic",
      prevTurn: p,
      currBody: Buffer.from(JSON.stringify(withBreakpoint(true)), "utf8"),
      currModel: CLAUDE,
      currTimestampMs: 10 * MIN,
      currUsage: usage(0, 0),
    });
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.ttlUncertain).toBe(true);
    expect(d.summary).toContain("this request's start is not recorded");
  });

  it("an OpenAI baseline with explicit positive cache writes confirms a cached prefix", () => {
    const body = { model: "gpt-5.4", messages: [{ role: "user", content: "x".repeat(6_000) }] };
    const more = { ...body, messages: [...body.messages, { role: "assistant", content: "a" }, { role: "user", content: "b" }] };
    const p = prev("openai", "gpt-5.4", body, { endpoint: "/v1/chat/completions", usage: usage(0, 4_000) });
    const d = diagnose(p, more, 30 * MIN);
    expect(d.kind).toBe("TTL_EXPIRED");
    expect(d.ttlUncertain ?? false).toBe(false);
    expect(d.summary).not.toContain("does not report cache writes");
  });
});
