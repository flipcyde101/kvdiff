import { describe, expect, it } from "vitest";
import { permutations, useCopies } from "./helpers/audit-logs.js";

/**
 * Neon T03 (and Astra's three-copy verification gap): the copies of one request are reconciled as a
 * set. What an unmeasured copy reported is kept even once a measured copy exists, every copy is
 * checked against every other once all are read, and TTL buckets that only sparse copies report
 * may not account for more writes than the measured write count unless the measured copy reported
 * that whole split itself. The outcome is the same in every arrival order.
 */

const { claudeOf, codexOf } = useCopies();
const outcome = (s: { requests: number; unmeasuredRequests: number }) => ({ requests: s.requests, unmeasuredRequests: s.unmeasuredRequests });

describe("T03: three copies reconcile the same in every order", () => {
  it("Codex: two sparse copies with different write counts beside a measured copy are contradictory", () => {
    const m = { input_tokens: 100_000, cached_input_tokens: 50_000, output_tokens: 10 };
    const s1 = { input_tokens: 100_000, cache_write_input_tokens: 10_000, output_tokens: 20 };
    const s2 = { input_tokens: 100_000, cache_write_input_tokens: 20_000, output_tokens: 30 };
    for (const order of permutations([m, s1, s2])) expect(outcome(codexOf(order))).toEqual({ requests: 0, unmeasuredRequests: 1 });
  });

  it("Claude: a 5m bucket and a 1h bucket from two sparse copies above the measured writes are unwitnessed", () => {
    const m = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, output_tokens: 10 };
    const s1 = { input_tokens: 1_000, cache_creation: { ephemeral_5m_input_tokens: 3_000 }, output_tokens: 20 };
    const s2 = { input_tokens: 1_000, cache_creation: { ephemeral_1h_input_tokens: 2_000 }, output_tokens: 30 };
    for (const order of permutations([m, s1, s2])) expect(outcome(claudeOf(order))).toEqual({ requests: 0, unmeasuredRequests: 1 });
  });

  it("Astra's matrix: 3,000 5m writes, 2,000 1h writes and 4,000 total writes, every order", () => {
    const a = { input_tokens: 1_000, cache_creation: { ephemeral_5m_input_tokens: 3_000 }, output_tokens: 5 };
    const b = { input_tokens: 1_000, cache_creation: { ephemeral_1h_input_tokens: 2_000 }, output_tokens: 5 };
    const c = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, output_tokens: 5 };
    for (const order of permutations([a, b, c])) expect(outcome(claudeOf(order))).toEqual({ requests: 0, unmeasuredRequests: 1 });
  });

  it("control: sparse buckets that fit the measured writes keep the request measured, with the final output", () => {
    const m = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, output_tokens: 10 };
    const s1 = { input_tokens: 1_000, cache_creation: { ephemeral_5m_input_tokens: 3_000 }, output_tokens: 20 };
    const s2 = { input_tokens: 1_000, cache_creation: { ephemeral_1h_input_tokens: 1_000 }, output_tokens: 30 };
    for (const order of permutations([m, s1, s2])) {
      const s = claudeOf(order);
      expect(outcome(s)).toEqual({ requests: 1, unmeasuredRequests: 0 });
      expect(s.outputTokens).toBe(30);
    }
  });

  it("control: a measured copy that reports the whole split itself is its witness (N05)", () => {
    const m = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_5m_input_tokens: 3_000, ephemeral_1h_input_tokens: 2_000 }, output_tokens: 10 };
    const s1 = { input_tokens: 1_000, cache_creation: { ephemeral_5m_input_tokens: 3_000 }, output_tokens: 20 };
    for (const order of permutations([m, s1])) expect(outcome(claudeOf(order))).toEqual({ requests: 1, unmeasuredRequests: 0 });
  });
});

describe("T03: two Claude copies whose sparse buckets overflow the measured writes", () => {
  it("one sparse 5m bucket above the write count", () => {
    const a = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, output_tokens: 10 };
    const b = { cache_creation: { ephemeral_5m_input_tokens: 9_000 }, output_tokens: 500 };
    for (const order of permutations([a, b])) expect(outcome(claudeOf(order))).toEqual({ requests: 0, unmeasuredRequests: 1 });
  });

  it("both sparse buckets together above the write count", () => {
    const a = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_5m_input_tokens: 3_000 }, output_tokens: 10 };
    const b = { input_tokens: 1_000, cache_creation: { ephemeral_5m_input_tokens: 3_000, ephemeral_1h_input_tokens: 2_000 }, output_tokens: 1_000 };
    for (const order of permutations([a, b])) expect(outcome(claudeOf(order))).toEqual({ requests: 0, unmeasuredRequests: 1 });
  });
});
