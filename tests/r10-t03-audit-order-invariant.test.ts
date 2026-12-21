import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs } from "../src/audit/logs.js";

/**
 * Neon T03 (and Astra's three-copy verification gap): the copies of one request are reconciled as a
 * set. What an unmeasured copy reported is kept even once a measured copy exists, every copy is
 * checked against every other once all are read, and TTL buckets that only sparse copies report
 * may not account for more writes than the measured write count unless the measured copy reported
 * that whole split itself. The outcome is the same in every arrival order.
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function logDir(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-t03-"));
  dirs.push(dir);
  writeFileSync(join(dir, "s.jsonl"), lines.join("\n"), "utf8");
  return dir;
}
const at = (i: number) => `2026-12-18T10:00:0${i}Z`;
const claudeRaw = (ts: string, id: string, usage: Record<string, unknown>) =>
  JSON.stringify({ type: "assistant", timestamp: ts, requestId: id, message: { id, model: "claude-sonnet-4-5", usage } });
const claudeOf = (copies: Array<Record<string, unknown>>) =>
  auditLocalLogs({ path: logDir(copies.map((u, i) => claudeRaw(at(i), "r1", u))), minPromptTokens: 1_000 }).sources.find((x) => x.source === "claude")!;
const ctx = JSON.stringify({ type: "turn_context", timestamp: at(0), payload: { model: "gpt-5.4" } });
const count = (i: number, last: Record<string, unknown>) =>
  JSON.stringify({
    type: "event_msg", timestamp: at(i),
    payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: { input_tokens: 500_000, cached_input_tokens: 40_000, output_tokens: 900, total_tokens: 500_900 } } },
  });
const codexOf = (copies: Array<Record<string, unknown>>) =>
  auditLocalLogs({ path: logDir([ctx, ...copies.map((u, i) => count(i + 1, u))]), minPromptTokens: 1_000 }).sources.find((x) => x.source === "codex")!;
function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}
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
