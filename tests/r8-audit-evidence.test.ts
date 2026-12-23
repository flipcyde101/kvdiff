import { describe, expect, it } from "vitest";
import { auditLocalLogs, LogAuditError } from "../src/audit/logs.js";
import { estimateCost } from "../src/pricing.js";
import { auditSource, codexContext as ctx, codexCount as count, useCopies } from "./helpers/audit-logs.js";

/**
 * Eighth review: Astra T03 (a sparse copy's TTL buckets and Codex writes are evidence too, and an
 * intrinsically impossible copy is contradictory before it is sparse) and Neon R14 (an empty path is
 * no default location; negative counters are no measurement).
 */

const { claudeOf, logDir } = useCopies();
const codexOf = (lines: string[]) => auditSource(logDir(lines), "codex");
const both = <T,>(a: T, b: T): T[][] => [[a, b], [b, a]];

describe("T03 A: conflicting Claude TTL buckets on a sparse copy", () => {
  const measured = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_5m_input_tokens: 3_000, ephemeral_1h_input_tokens: 1_000 }, output_tokens: 10 };
  it("buckets the copies disagree on leave the request unmeasured, in both orders", () => {
    const sparse = { input_tokens: 1_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 3_000 }, output_tokens: 1_000 };
    for (const order of both(measured, sparse)) {
      const s = claudeOf(order);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
    }
  });
  it("agreeing buckets still carry the final output", () => {
    const sparse = { input_tokens: 1_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_5m_input_tokens: 3_000, ephemeral_1h_input_tokens: 1_000 }, output_tokens: 1_000 };
    for (const order of both(measured, sparse)) {
      const s = claudeOf(order);
      expect(s.requests).toBe(1);
      expect(s.outputTokens).toBe(1_000);
    }
  });
});

describe("T03 B: a Codex copy without reads whose writes exceed its prompt", () => {
  const measured = { input_tokens: 100_000, cached_input_tokens: 20_000, cache_write_input_tokens: 80_000, output_tokens: 10 };
  it("is contradictory, in both orders", () => {
    const sparse = { input_tokens: 100_000, cache_write_input_tokens: 100_001, output_tokens: 1_000 };
    for (const order of both(measured, sparse)) {
      const s = codexOf([ctx, ...order.map((u, i) => count(i + 1, u))]);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
    }
  });
  it("a sparse copy reporting other writes contradicts the measured one", () => {
    const sparse = { input_tokens: 100_000, cache_write_input_tokens: 70_000, output_tokens: 1_000 };
    for (const order of both(measured, sparse)) {
      const s = codexOf([ctx, ...order.map((u, i) => count(i + 1, u))]);
      expect(s.requests).toBe(0);
    }
  });
  it("agreeing writes carry the final output", () => {
    const sparse = { input_tokens: 100_000, cache_write_input_tokens: 80_000, output_tokens: 1_000 };
    for (const order of both(measured, sparse)) {
      const s = codexOf([ctx, ...order.map((u, i) => count(i + 1, u))]);
      expect(s.requests).toBe(1);
      expect(s.outputTokens).toBe(1_000);
    }
  });
});

describe("R14: an empty path and negative counters", () => {
  it("an empty --path is a path that does not exist, never the default locations", () => {
    let err: unknown;
    try {
      auditLocalLogs({ path: "" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LogAuditError);
    expect((err as LogAuditError).code).toBe("AUDIT_PATH_NOT_FOUND");
  });

  it("a negative Codex cache-read count is no measurement", () => {
    const s = codexOf([ctx, count(1, { input_tokens: 1_000, cached_input_tokens: -500, output_tokens: 10 })]);
    expect(s.requests).toBe(0);
    expect(s.unmeasuredRequests).toBe(1);
  });

  it("a negative Codex prompt is no measurement either", () => {
    const s = codexOf([ctx, count(1, { input_tokens: -100, cached_input_tokens: 0, output_tokens: 10 })]);
    expect(s.requests).toBe(0);
    expect(s.unmeasuredRequests).toBe(1);
  });

  it("a negative Claude counter is no measurement", () => {
    const s = claudeOf([{ input_tokens: 1_000, cache_read_input_tokens: -9_000, cache_creation_input_tokens: 4_000, output_tokens: 10 }]);
    expect(s.requests).toBe(0);
    expect(s.unmeasuredRequests).toBe(1);
  });

  it("estimateCost never prices a negative count", () => {
    const c = estimateCost("claude-sonnet-4-5", { inputTokens: -1_000, cacheReadTokens: -500, cacheWriteTokens: 0, outputTokens: -10, totalPromptTokens: 0 });
    expect(c.inputCostUsd).toBeGreaterThanOrEqual(0);
    expect(c.cacheReadCostUsd).toBeGreaterThanOrEqual(0);
    expect(c.outputCostUsd).toBeGreaterThanOrEqual(0);
    expect(c.costUsd).toBeGreaterThanOrEqual(0);
    expect(c.cacheHitRate).toBeGreaterThanOrEqual(0);
  });
});
