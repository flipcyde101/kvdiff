import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs } from "../src/audit/logs.js";

/**
 * Astra T03 (ninth round), Neon S10: copies of one request are checked as a union, not only counter
 * by counter, and impossible or promptless Codex counters are unmeasured, never clamped or dropped.
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function logDir(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-s10-"));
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

describe("Codex: reads from one copy and writes from another must fit the prompt", () => {
  const measured = { input_tokens: 100_000, cached_input_tokens: 90_000, output_tokens: 10 };
  it("90,000 reads and 20,000 writes in a 100,000-token prompt: unmeasured, in both orders", () => {
    const sparse = { input_tokens: 100_000, cache_write_input_tokens: 20_000, output_tokens: 1_000 };
    for (const order of permutations([measured, sparse])) {
      const s = codexOf(order);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
    }
  });

  it("three copies, every order", () => {
    const sparse = { input_tokens: 100_000, cache_write_input_tokens: 20_000, output_tokens: 1_000 };
    const echo = { input_tokens: 100_000, output_tokens: 500 };
    for (const order of permutations([measured, sparse, echo])) {
      const s = codexOf(order);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
    }
  });

  it("writes that fit beside the reads still carry the final output", () => {
    const sparse = { input_tokens: 100_000, cache_write_input_tokens: 8_000, output_tokens: 1_000 };
    for (const order of permutations([measured, sparse, { input_tokens: 100_000, output_tokens: 500 }])) {
      const s = codexOf(order);
      expect(s.requests).toBe(1);
      expect(s.outputTokens).toBe(1_000);
    }
  });
});

describe("Codex: impossible and promptless counters", () => {
  it("more cached than prompt tokens is contradictory, not a 100% hit", () => {
    const s = codexOf([{ input_tokens: 1_000, cached_input_tokens: 5_000, output_tokens: 50 }]);
    expect(s.requests).toBe(0);
    expect(s.unmeasuredRequests).toBe(1);
  });

  it("no prompt tokens beside output or reads is an unmeasured request, not dropped", () => {
    for (const last of [{ output_tokens: 200 }, { input_tokens: 0, cached_input_tokens: 5_000, output_tokens: 200 }]) {
      const s = codexOf([last]);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
    }
  });

  it("an empty record is still nothing", () => {
    const s = auditLocalLogs({ path: logDir([ctx, count(1, { input_tokens: 0, output_tokens: 0 })]), minPromptTokens: 1_000 }).sources.find((x) => x.source === "codex");
    expect(s?.unmeasuredRequests ?? 0).toBe(0);
    expect(s?.requests ?? 0).toBe(0);
  });
});

describe("Claude: TTL buckets from different copies must fit the write count", () => {
  const measured = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_5m_input_tokens: 3_000 }, output_tokens: 10 };
  it("3,000 at 5m from one copy and 2,000 at 1h from the other exceed 4,000 writes: unmeasured, in both orders", () => {
    const sparse = { input_tokens: 1_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_1h_input_tokens: 2_000 }, output_tokens: 1_000 };
    for (const order of permutations([measured, sparse])) {
      const s = claudeOf(order);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
    }
  });

  it("complementary buckets that fit keep the request measured", () => {
    const sparse = { input_tokens: 1_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_1h_input_tokens: 1_000 }, output_tokens: 1_000 };
    for (const order of permutations([measured, sparse])) {
      const s = claudeOf(order);
      expect(s.requests).toBe(1);
      expect(s.outputTokens).toBe(1_000);
    }
  });
});
