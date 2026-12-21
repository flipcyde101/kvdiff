import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { detectCompaction } from "../src/diff/compaction.js";
import type { BaselineRelation, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";
import { DEMO_SUMMARY_DETAIL, DEMO_SYSTEM, DEMO_TOOLS } from "./helpers/compaction-sizes.js";

/**
 * Owner decision, 2026-12-20: kvdiff 0.2.0 counts no compaction loss. A compaction turn, confirmed or
 * possible, is never charged as a cache miss:
 * - confirmed (COMPACTED): its one-time re-cache figure and nothing else;
 * - possible (an agent's own compaction whose link or cache service is unproven): its loss is not
 *   measured (wastedUsd null, never $0), so it counts among the turns unmeasured.
 * A compaction is confirmed only when the kept part's token bound is known and above 0, the cache
 * reads reach it and the baseline reported prompt tokens (Neon S04).
 * A history merely shaped like a compaction (no summary marker, changed context, ...) is not shown to
 * be one and keeps its ordinary accounting.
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
const summary = { role: "user", content: `${CC_OPENING}a per-event lock now serializes the webhook deliveries.` };
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests again.` }));
const usage = (read: number, total: number): TokenUsage => ({
  inputTokens: 10, cacheReadTokens: read, cacheWriteTokens: total - read - 10, outputTokens: 50, totalPromptTokens: total,
});
const zeroPrompt: TokenUsage = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalPromptTokens: 0 };

const tools16k = Array.from({ length: 8 }, (_, i) => ({ name: `tool_${i}`, description: prose(1_900), input_schema: { type: "object" } }));
const system64k = [{ type: "text", text: prose(64_000), cache_control: { type: "ephemeral" } }];
const body = (messages: unknown[], extra: Record<string, unknown> = {}) => ({ model: claude, system: system64k, tools: tools16k, messages, ...extra });

/** A possible compaction: no miss counted, the loss not measured, and the label says both. */
function expectPossibleUnmeasured(d: ReturnType<typeof diagnose>): void {
  expect(d.kind).toBe("NONE");
  expect(d.compaction).toMatchObject({ confidence: "possible", expected: false, prefixService: "unknown", recacheUsd: null });
  expect(d.compaction).not.toHaveProperty("keptShortfallTokens");
  expect(d.compaction!.evidenceGaps ?? []).not.toContain("prefix_not_served");
  expect(d.wastedTokens).toBe(0);
  expect(d.wastedUsd).toBeNull();
  expect(d.wastedMs ?? null).toBeNull();
  expect(d.summary).toMatch(/^Possible context compaction/);
  expect(d.summary).toMatch(/loss is not measured/);
  expect(d.summary).not.toMatch(/at least|counted as an ordinary miss|Counted as a miss/);
}

describe("no miss loss on a possible compaction", () => {
  const p = prev("anthropic", claude, body(history(30)), usage(120_000, 122_000));

  it("more uncached than the summary's bytes can hold (the old proven shortfall): unmeasured, never at least N", () => {
    const d = diagnose("anthropic", claude, p, body([summary]), usage(4_000, 20_000));
    expectPossibleUnmeasured(d);
    expect(d.compaction!.evidenceGaps).toEqual([]);
  });

  it("nothing read from cache: unmeasured", () => {
    expectPossibleUnmeasured(diagnose("anthropic", claude, p, body([summary]), usage(0, 20_000)));
  });

  it("an agent's compaction of a turn not proven its predecessor: unmeasured, not an ordinary miss of the whole prompt", () => {
    const q = prev("anthropic", claude, body(history(30)), usage(120_000, 122_000), "unproven");
    const d = diagnose("anthropic", claude, q, body([summary]), usage(0, 20_000));
    expectPossibleUnmeasured(d);
    expect(d.compaction!.evidenceGaps).toEqual(["baseline_not_proven"]);
    expect(d.summary).toMatch(/not the proven predecessor/);
  });

  it("an unpriced model: still unmeasured, never a token-only loss", () => {
    const model = "claude-unknown-9";
    const q = prev("anthropic", model, body(history(30)), usage(120_000, 122_000));
    const d = diagnose("anthropic", model, q, body([summary]), usage(4_000, 20_000));
    expectPossibleUnmeasured(d);
  });

  it("within the ordinary hit margin its loss is still not measured, never $0 (Astra B10-03)", () => {
    const tiny = { role: "user", content: `${CC_OPENING}done.` };
    const d = diagnose("anthropic", claude, prev("anthropic", claude, body(history(30)), usage(19_000, 20_000)), body([tiny]), usage(19_990, 20_060));
    expectPossibleUnmeasured(d);
  });

  it("control: an ordinary healthy hit with no compaction shape keeps its measured zero", () => {
    const h = history(30);
    const d = diagnose("anthropic", claude, prev("anthropic", claude, body(h), usage(19_000, 20_000)), body([...h, { role: "user", content: "One more." }]), usage(19_990, 20_060));
    expect(d.kind).toBe("NONE");
    expect(d.wastedUsd).toBe(0);
    expect(d.compaction).toBeUndefined();
  });
});

describe("a history only shaped like a compaction keeps ordinary accounting", () => {
  it("no summary marker (an ordinary rewind): a counted HISTORY_MUTATED miss with the note", () => {
    const p = prev("anthropic", claude, body(history(30)), usage(120_000, 122_000));
    const d = diagnose("anthropic", claude, p, body([{ role: "user", content: "Start over: fix the duplicate charge race." }]), usage(0, 20_000));
    expect(d.kind).toBe("HISTORY_MUTATED");
    expect(d.compaction?.evidenceGaps).toContain("no_summary_marker");
    expect(d.wastedTokens).toBeGreaterThan(0);
    expect(d.wastedUsd).toBeGreaterThan(0);
    expect(d.summary).toMatch(/counted as an ordinary miss/);
  });
});

describe("Neon S04: confirm strictly", () => {
  it("a baseline that reported no prompt tokens confirms nothing and counts nothing", () => {
    const p = prev("anthropic", claude, body(history(30)), zeroPrompt);
    const d = diagnose("anthropic", claude, p, body([summary]), usage(20_000, 20_200));
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.wastedTokens).toBe(0);
    expect(d.wastedUsd ?? 0).toBe(0);
  });

  it("a kept part its bytes do not bound (server tools) is never confirmed by reads reaching the baseline's prompt", () => {
    const tools = [{ type: "bash_20250124", name: "bash" }];
    const b = (messages: unknown[]) => ({ model: claude, system: "You are a coding agent.", tools, messages });
    const p = prev("anthropic", claude, b(history(20)), usage(9_000, 10_000));
    expect(detectCompaction("anthropic", JSON.parse(p.rawRequestBody), b([summary]))!.keptTokenBound).toBeNull();
    // Reads that reach the baseline's prompt are never a confirmation, and the loss of the possible
    // compaction is not measured, hit margin or not (Astra B10-03).
    expectPossibleUnmeasured(diagnose("anthropic", claude, p, b([summary]), usage(10_000, 10_400)));
    // Below it, the loss is not measured.
    expectPossibleUnmeasured(diagnose("anthropic", claude, p, b([summary]), usage(9_000, 12_000)));
  });

  it("nothing kept in front of the summary (a bound of 0) is not confirmed: unmeasured", () => {
    const b = (messages: unknown[]) => ({ model: claude, messages });
    const p = prev("anthropic", claude, b(history(20)), usage(9_000, 10_000));
    expect(detectCompaction("anthropic", JSON.parse(p.rawRequestBody), b([summary]))!.keptTokenBound).toBe(0);
    expectPossibleUnmeasured(diagnose("anthropic", claude, p, b([summary]), usage(0, 8_000)));
  });

  it("reads reaching a known, positive bound against a measured baseline still confirm", () => {
    // Sized like the demo, so the request's sizes can hold the measured prompt (Astra R04).
    const b = (messages: unknown[]) => ({ model: claude, system: DEMO_SYSTEM, tools: DEMO_TOOLS, messages });
    const p = prev("anthropic", claude, b(history(16)), usage(112_000, 116_800));
    const d = diagnose("anthropic", claude, p, b([{ ...summary, content: `${summary.content} ${DEMO_SUMMARY_DETAIL}` }]), usage(78_000, 82_800));
    expect(d.kind).toBe("COMPACTED");
    expect(d.compaction).toMatchObject({ confidence: "confirmed", prefixService: "served", uncachedTokens: 4_800 });
    expect(d.wastedTokens).toBe(4_800);
  });
});
