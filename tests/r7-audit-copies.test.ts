import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs } from "../src/audit/logs.js";

/** Seventh review, T02 and T03: copies of one request are reconciled the same way in every order. */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function logDir(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-r7-"));
  dirs.push(dir);
  writeFileSync(join(dir, "s.jsonl"), lines.join("\n"), "utf8");
  return dir;
}
const at = (i: number) => `2026-12-17T10:00:0${i}Z`;
const claudeRaw = (ts: string, id: string, usage: Record<string, unknown>) =>
  JSON.stringify({ type: "assistant", timestamp: ts, requestId: id, message: { id, model: "claude-sonnet-4-5", usage } });
/** The Claude source report of these copies of request r1, written in this order (the file path is not part of it). */
const claudeOf = (copies: Array<Record<string, unknown>>) =>
  auditLocalLogs({ path: logDir(copies.map((u, i) => claudeRaw(at(i), "r1", u))), minPromptTokens: 1_000 }).sources.find((x) => x.source === "claude")!;

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

describe("T02: TTL buckets from several copies reconcile the same way in every order", () => {
  const base = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, output_tokens: 5 };
  const a = { ...base, cache_creation: { ephemeral_5m_input_tokens: 4_000 } };
  const b = { ...base, cache_creation: { ephemeral_1h_input_tokens: 4_000 } };
  const c = { ...base, output_tokens: 40, cache_creation: { ephemeral_5m_input_tokens: 4_000, ephemeral_1h_input_tokens: 4_000 } };

  it("a copy that reports the whole split backs it: all six orders give the same measured request", () => {
    const reports = permutations([a, b, c]).map((order) => claudeOf(order));
    expect(reports).toHaveLength(6);
    for (const s of reports) {
      expect(s.requests).toBe(1);
      expect(s.unmeasuredRequests).toBe(0);
      // The split the third copy reported in full is billed in full, as for that copy alone.
      expect(s.totalPromptTokens).toBe(18_000);
      expect(s.cacheWrite5mTokens).toBe(4_000);
      expect(s.cacheWrite1hTokens).toBe(4_000);
      expect(s.outputTokens).toBe(40);
      expect(s).toEqual(reports[0]);
    }
    // The same figures as the complete copy on its own.
    const alone = claudeOf([c]);
    expect(reports[0].totalPromptTokens).toBe(alone.totalPromptTokens);
    expect(reports[0].estimatedInputCostUsd).not.toBeNull();
    expect(reports[0].estimatedInputCostUsd).toBe(alone.estimatedInputCostUsd);
  });

  it("without such a copy the combined split was measured by no one: unmeasured in every order", () => {
    for (const order of [...permutations([a, b]), ...permutations([a, b, base])]) {
      const s = claudeOf(order);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
      expect(s.totalPromptTokens).toBe(0);
    }
  });

  it("a copy that contradicts a bucket leaves the request unmeasured in every order", () => {
    const other = { ...base, cache_creation: { ephemeral_5m_input_tokens: 4_000, ephemeral_1h_input_tokens: 2_000 } };
    for (const order of permutations([a, b, other])) {
      const s = claudeOf(order);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
    }
    // Also when the complete copy is there too: the 1h bucket was reported as 4,000 and as 2,000.
    for (const order of permutations([a, c, other])) {
      const s = claudeOf(order);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
    }
  });

  it("the next request is compared the same way after every order", () => {
    const next = { input_tokens: 500, cache_read_input_tokens: 14_000, cache_creation_input_tokens: 300, output_tokens: 7 };
    const reports = permutations([a, b, c]).map((order) => {
      const lines = [...order.map((u, i) => claudeRaw(at(i), "r1", u)), claudeRaw(at(5), "r2", next)];
      return auditLocalLogs({ path: logDir(lines), minPromptTokens: 1_000 }).sources.find((x) => x.source === "claude")!;
    });
    for (const s of reports) {
      expect(s.requests).toBe(2);
      expect(s).toEqual(reports[0]);
    }
  });
});
