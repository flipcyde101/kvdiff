import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs } from "../src/audit/logs.js";

/**
 * Neon U12 (after Astra B10-04): Codex writes every counter of last_token_usage, so an explicit
 * `cache_write_input_tokens: 0` on a copy without cached_input_tokens is a count, not a placeholder.
 * It was dropped (only positive values were kept as evidence), so it was never checked against a
 * measured copy reporting writes.
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const at = (i: number) => `2026-12-18T10:00:0${i}Z`;
const ctx = JSON.stringify({ type: "turn_context", timestamp: at(0), payload: { model: "gpt-5.4" } });
const count = (i: number, last: Record<string, unknown>) =>
  JSON.stringify({
    type: "event_msg", timestamp: at(i),
    payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: { input_tokens: 500_000, cached_input_tokens: 40_000, output_tokens: 900, total_tokens: 500_900 } } },
  });
function codexOf(copies: Array<Record<string, unknown>>) {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-u12-"));
  dirs.push(dir);
  writeFileSync(join(dir, "s.jsonl"), [ctx, ...copies.map((u, i) => count(i + 1, u))].join("\n"), "utf8");
  return auditLocalLogs({ path: dir, minPromptTokens: 1_000 }).sources.find((x) => x.source === "codex")!;
}
function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}
const outcome = (s: { requests: number; unmeasuredRequests: number }) => ({ requests: s.requests, unmeasuredRequests: s.unmeasuredRequests });

describe("U12: an explicit zero write on a sparse Codex copy is evidence", () => {
  it("measured 5,000 writes beside a sparse copy reporting 0 writes: contradictory, in both orders", () => {
    const m = { input_tokens: 100_000, cached_input_tokens: 90_000, cache_write_input_tokens: 5_000, output_tokens: 10 };
    const s = { input_tokens: 100_000, cache_write_input_tokens: 0, output_tokens: 1_000 };
    for (const order of permutations([m, s])) expect(outcome(codexOf(order))).toEqual({ requests: 0, unmeasuredRequests: 1 });
  });

  it("two sparse copies reporting 0 and 5,000 writes beside an implied-write measured copy: contradictory, every order", () => {
    const m = { input_tokens: 100_000, cached_input_tokens: 90_000, output_tokens: 10 };
    const s1 = { input_tokens: 100_000, cache_write_input_tokens: 0, output_tokens: 20 };
    const s2 = { input_tokens: 100_000, cache_write_input_tokens: 5_000, output_tokens: 30 };
    for (const order of permutations([m, s1, s2])) expect(outcome(codexOf(order))).toEqual({ requests: 0, unmeasuredRequests: 1 });
  });

  it("control: a sparse copy agreeing on 0 writes, or reporting no write field, stays measured", () => {
    const m = { input_tokens: 100_000, cached_input_tokens: 90_000, cache_write_input_tokens: 0, output_tokens: 10 };
    for (const s of [{ input_tokens: 100_000, cache_write_input_tokens: 0, output_tokens: 1_000 }, { input_tokens: 100_000, output_tokens: 1_000 }]) {
      for (const order of permutations([m, s])) expect(outcome(codexOf(order))).toEqual({ requests: 1, unmeasuredRequests: 0 });
    }
  });
});
