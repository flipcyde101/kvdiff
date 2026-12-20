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

describe("T03: a sparse copy that contradicts the measured one does not lend it its output", () => {
  const measured = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, output_tokens: 10 };

  it("a conflicting positive input count: unmeasured in both orders, no priced output", () => {
    const sparse = { input_tokens: 20_000, output_tokens: 1_000 };
    for (const order of permutations([measured, sparse])) {
      const s = claudeOf(order);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
      expect(s.outputTokens).toBe(0);
      expect(s.totalPromptTokens).toBe(0);
    }
  });

  it("a conflicting positive read count, or write count: unmeasured in both orders", () => {
    const sparseRead = { cache_read_input_tokens: 5_000, output_tokens: 1_000 };
    const sparseWrite = { input_tokens: 1_000, cache_creation_input_tokens: 7_000, output_tokens: 1_000 };
    for (const sparse of [sparseRead, sparseWrite]) {
      for (const order of permutations([measured, sparse])) {
        const s = claudeOf(order);
        expect(s.requests).toBe(0);
        expect(s.unmeasuredRequests).toBe(1);
        expect(s.outputTokens).toBe(0);
      }
    }
  });

  it("the contradiction is sticky: an agreeing copy does not bring the measurement back, in any order", () => {
    const sparse = { input_tokens: 20_000, output_tokens: 1_000 };
    for (const order of permutations([measured, sparse, { ...measured, output_tokens: 12 }])) {
      const s = claudeOf(order);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
    }
  });

  it("two sparse copies that contradict each other leave the request unmeasured whatever comes later", () => {
    const one = { input_tokens: 20_000, output_tokens: 1 };
    const two = { input_tokens: 1_000, output_tokens: 2 };
    for (const order of permutations([one, two, measured])) {
      const s = claudeOf(order);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
    }
  });

  it("a sparse copy that agrees on what it reports still carries the final output", () => {
    const agreeing = [
      { input_tokens: 1_000, output_tokens: 1_000 },
      { input_tokens: 1_000, cache_read_input_tokens: 9_000, output_tokens: 1_000 },
      { cache_creation_input_tokens: 4_000, output_tokens: 1_000 },
    ];
    for (const sparse of agreeing) {
      for (const order of permutations([measured, sparse])) {
        const s = claudeOf(order);
        expect(s.requests).toBe(1);
        expect(s.outputTokens).toBe(1_000);
        expect(s.totalPromptTokens).toBe(14_000);
      }
    }
  });

  it("output-only copies and zero placeholders are not evidence against the measured copy", () => {
    const placeholders = [
      { output_tokens: 1_000 },
      { input_tokens: 0, output_tokens: 1_000 },
      { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1_000 },
    ];
    for (const sparse of placeholders) {
      for (const order of permutations([measured, sparse])) {
        const s = claudeOf(order);
        expect(s.requests).toBe(1);
        expect(s.outputTokens).toBe(1_000);
        expect(s.totalPromptTokens).toBe(14_000);
      }
    }
  });
});

describe("T03: Codex copies without a cache-read count", () => {
  const codexDir = (lines: string[]) => logDir(lines);
  const ctx = JSON.stringify({ type: "turn_context", timestamp: at(0), payload: { model: "gpt-5.4" } });
  const count = (i: number, last: Record<string, unknown>) =>
    JSON.stringify({
      type: "event_msg", timestamp: at(i),
      payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: { input_tokens: 50_000, cached_input_tokens: 40_000, output_tokens: 900, total_tokens: 50_900 } } },
    });
  const codexOf = (lines: string[]) => auditLocalLogs({ path: codexDir(lines), minPromptTokens: 1_000 }).sources.find((x) => x.source === "codex")!;
  const full = { input_tokens: 12_000, cached_input_tokens: 10_000, output_tokens: 30 };

  it("a copy naming another prompt size contradicts the measured one, in both orders", () => {
    const sparse = { input_tokens: 30_000, output_tokens: 500 };
    for (const order of permutations([full, sparse])) {
      const s = codexOf([ctx, ...order.map((u, i) => count(i + 1, u))]);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
      expect(s.outputTokens).toBe(0);
    }
  });

  it("a copy naming the same prompt size carries the final output", () => {
    const sparse = { input_tokens: 12_000, output_tokens: 500 };
    for (const order of permutations([full, sparse])) {
      const s = codexOf([ctx, ...order.map((u, i) => count(i + 1, u))]);
      expect(s.requests).toBe(1);
      expect(s.outputTokens).toBe(500);
      expect(s.totalPromptTokens).toBe(12_000);
    }
  });
});
