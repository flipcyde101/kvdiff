import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs } from "../src/audit/logs.js";

/**
 * Seventh review, N10: Codex reports cache writes inside `input_tokens`. The offline auditor kept
 * them in the uncached input as well, so every written token was billed twice (input rate plus
 * write rate) and the prompt grew past the long-context threshold. It now reads the counters the
 * way the live OpenAI parser does.
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function logDir(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-r7-"));
  dirs.push(dir);
  writeFileSync(join(dir, "c.jsonl"), lines.join("\n"), "utf8");
  return dir;
}
const turnContext = (ts: string, model: string) => JSON.stringify({ timestamp: ts, type: "turn_context", payload: { model } });
function tokenCount(ts: string, last: Record<string, number>, totalInput: number): string {
  return JSON.stringify({
    timestamp: ts,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { last_token_usage: { output_tokens: 500, ...last }, total_token_usage: { input_tokens: totalInput, cached_input_tokens: 0, output_tokens: 500, total_tokens: totalInput } },
    },
  });
}
const codexOf = (lines: string[]) => auditLocalLogs({ path: logDir(lines), minPromptTokens: 1_000 }).sources.find((x) => x.source === "codex")!;
const at = (i: number) => `2026-12-17T10:00:0${i}Z`;
// gpt-6.3-astra: $8 input, $0.40 cache read, $10 cache write per million; long context above 272,000.
const ASTRA = "gpt-6.3-astra";

describe("N10: Codex cache writes are part of input_tokens, not added to them", () => {
  it("the reviewer's request: 20,000 read and 80,000 written of a 100,000-token prompt cost $0.808", () => {
    const s = codexOf([
      turnContext(at(0), ASTRA),
      tokenCount(at(1), { input_tokens: 100_000, cached_input_tokens: 20_000, cache_write_input_tokens: 80_000 }, 100_000),
    ]);
    expect(s.requests).toBe(1);
    expect(s.totalPromptTokens).toBe(100_000);
    expect(s.cacheReadTokens).toBe(20_000);
    expect(s.cacheWriteTokens).toBe(80_000);
    expect(s.uncachedInputTokens).toBe(0);
    expect(s.weightedCacheHitRate).toBeCloseTo(0.2, 10);
    expect(s.estimatedUncachedInputCostUsd).toBe(0);
    expect(s.estimatedCacheWriteCostUsd).toBeCloseTo(0.8, 10);
    expect(s.estimatedInputCostUsd).toBeCloseTo(0.808, 10);
  });

  it("a 200,000-token prompt with 160,000 written stays under the long-context threshold", () => {
    const s = codexOf([
      turnContext(at(0), ASTRA),
      tokenCount(at(1), { input_tokens: 200_000, cached_input_tokens: 40_000, cache_write_input_tokens: 160_000 }, 200_000),
    ]);
    expect(s.totalPromptTokens).toBe(200_000);
    expect(s.uncachedInputTokens).toBe(0);
    // 40,000 x $0.40 + 160,000 x $10, at the standard (not the long-context) rates.
    expect(s.estimatedInputCostUsd).toBeCloseTo(0.016 + 1.6, 10);
    expect(s.costUncertainRequests).toBe(0);
  });

  it("part of the remainder written: the rest is ordinary input", () => {
    const s = codexOf([
      turnContext(at(0), ASTRA),
      tokenCount(at(1), { input_tokens: 100_000, cached_input_tokens: 20_000, cache_write_input_tokens: 30_000 }, 100_000),
    ]);
    expect(s.totalPromptTokens).toBe(100_000);
    expect(s.uncachedInputTokens).toBe(50_000);
    expect(s.cacheWriteTokens).toBe(30_000);
    expect(s.estimatedInputCostUsd).toBeCloseTo(0.008 + 0.3 + 0.4, 10);
  });

  it("a write count larger than the prompt left after reads is a conflict: the request is unmeasured", () => {
    const s = codexOf([
      turnContext(at(0), ASTRA),
      tokenCount(at(1), { input_tokens: 50_000, cached_input_tokens: 40_000, cache_write_input_tokens: 30_000 }, 50_000),
    ]);
    expect(s.requests).toBe(0);
    expect(s.unmeasuredRequests).toBe(1);
    expect(s.totalPromptTokens).toBe(0);
    expect(s.cacheWriteTokens).toBe(0);
  });

  it("a conflicting copy leaves its request unmeasured whatever another copy says, in either order", () => {
    const conflict = { input_tokens: 50_000, cached_input_tokens: 40_000, cache_write_input_tokens: 30_000 };
    const plain = { input_tokens: 50_000, cached_input_tokens: 40_000, cache_write_input_tokens: 10_000 };
    for (const order of [[conflict, plain], [plain, conflict], [plain, conflict, plain]]) {
      const s = codexOf([turnContext(at(0), ASTRA), ...order.map((u, i) => tokenCount(at(i + 1), u, 50_000))]);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
      expect(s.totalPromptTokens).toBe(0);
    }
  });

  it("a copy without a write count and one with it describe the same prompt, in either order", () => {
    const implied = { input_tokens: 50_000, cached_input_tokens: 40_000 };
    const explicit = { ...implied, cache_write_input_tokens: 10_000 };
    for (const order of [[implied, explicit], [explicit, implied]]) {
      const s = codexOf([turnContext(at(0), ASTRA), ...order.map((u, i) => tokenCount(at(i + 1), u, 50_000))]);
      expect(s.requests).toBe(1);
      expect(s.unmeasuredRequests).toBe(0);
      expect(s.totalPromptTokens).toBe(50_000);
      expect(s.cacheWriteTokens).toBe(10_000);
      expect(s.uncachedInputTokens).toBe(0);
      // The explicit count is exact: no CACHE_WRITE_UNREPORTED estimate.
      expect(s.costUncertainRequests).toBe(0);
    }
  });

  it("copies that disagree about the prompt are still contradictory", () => {
    const s = codexOf([
      turnContext(at(0), ASTRA),
      tokenCount(at(1), { input_tokens: 50_000, cached_input_tokens: 40_000 }, 50_000),
      tokenCount(at(2), { input_tokens: 60_000, cached_input_tokens: 40_000, cache_write_input_tokens: 10_000 }, 50_000),
    ]);
    expect(s.requests).toBe(0);
    expect(s.unmeasuredRequests).toBe(1);
  });
});
