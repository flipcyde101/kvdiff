import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs } from "../src/audit/logs.js";

/**
 * Neon U03 (residual of T03): whether TTL buckets that no single copy reported together account for
 * more writes than the measured write count is a property of the whole set of copies, decided once
 * every copy is read. A pair of sparse copies (5m from one, 1h from the other) is no contradiction on
 * its own: a measured copy that reports the whole split itself (N05) witnesses it, in whatever order
 * it arrives. Without such a witness the request is unmeasured, in every order too.
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function logDir(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-u03-"));
  dirs.push(dir);
  writeFileSync(join(dir, "s.jsonl"), lines.join("\n"), "utf8");
  return dir;
}
const at = (i: number) => `2026-12-18T10:00:0${i}Z`;
const claudeRaw = (ts: string, id: string, usage: Record<string, unknown>) =>
  JSON.stringify({ type: "assistant", timestamp: ts, requestId: id, message: { id, model: "claude-sonnet-4-5", usage } });
const claudeOf = (copies: Array<Record<string, unknown>>) =>
  auditLocalLogs({ path: logDir(copies.map((u, i) => claudeRaw(at(i), "r1", u))), minPromptTokens: 1_000 }).sources.find((x) => x.source === "claude")!;
function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}
const outcome = (s: { requests: number; unmeasuredRequests: number; totalPromptTokens: number; outputTokens: number }) => ({
  requests: s.requests,
  unmeasuredRequests: s.unmeasuredRequests,
  totalPromptTokens: s.totalPromptTokens,
  outputTokens: s.outputTokens,
});
const sameInEveryOrder = (copies: Array<Record<string, unknown>>) => {
  const results = permutations(copies).map((order) => outcome(claudeOf(order)));
  for (const r of results) expect(r).toEqual(results[0]);
  return results[0];
};

// A measured copy that reports the whole split (3,000 + 2,000 = 5,000 over 4,000 writes): N05's witness.
const M3 = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_5m_input_tokens: 3_000, ephemeral_1h_input_tokens: 2_000 }, output_tokens: 10 };
const WITNESSED = { requests: 1, unmeasuredRequests: 0, totalPromptTokens: 15_000 };

describe("U03: the TTL witness is decided for the whole set of copies", () => {
  it("example 1: M2 (1h only), S (5m only, no reads) and the witness M3, all six orders measured alike", () => {
    const M2 = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_1h_input_tokens: 2_000 }, output_tokens: 10 };
    const S = { input_tokens: 1_000, cache_creation: { ephemeral_5m_input_tokens: 3_000 }, output_tokens: 50 };
    expect(sameInEveryOrder([M2, S, M3])).toEqual({ ...WITNESSED, outputTokens: 50 });
  });

  it("example 2: the witness M3 with two sparse subsets of its split, all six orders measured", () => {
    const S1 = { input_tokens: 1_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_5m_input_tokens: 3_000 }, output_tokens: 20 };
    const S2 = { input_tokens: 1_000, cache_creation: { ephemeral_1h_input_tokens: 2_000 }, output_tokens: 30 };
    expect(sameInEveryOrder([M3, S1, S2])).toEqual({ ...WITNESSED, outputTokens: 30 });
  });

  it("Astra's matrix: a complete witness beside overlapping sparse evidence, every order", () => {
    const A = { input_tokens: 1_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_5m_input_tokens: 3_000 }, output_tokens: 5 };
    const B = { input_tokens: 1_000, cache_creation: { ephemeral_1h_input_tokens: 2_000 }, output_tokens: 5 };
    expect(sameInEveryOrder([M3, A, B])).toEqual({ ...WITNESSED, outputTokens: 10 });
  });

  it("control: the same sparse pair beside a measured copy that reports no split is unmeasured in every order", () => {
    const M = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, output_tokens: 10 };
    const S1 = { input_tokens: 1_000, cache_creation: { ephemeral_5m_input_tokens: 3_000 }, output_tokens: 20 };
    const S2 = { input_tokens: 1_000, cache_creation: { ephemeral_1h_input_tokens: 2_000 }, output_tokens: 30 };
    expect(sameInEveryOrder([M, S1, S2])).toMatchObject({ requests: 0, unmeasuredRequests: 1 });
    // A measured copy reporting only one bucket is no witness of the other either.
    const M2 = { ...M, cache_creation: { ephemeral_1h_input_tokens: 2_000 } };
    expect(sameInEveryOrder([M2, S1])).toMatchObject({ requests: 0, unmeasuredRequests: 1 });
  });
});
