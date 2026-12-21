import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs } from "../src/audit/logs.js";

/** Sixth review, S01 and F03: duplicate copies of one request, reconciled offline. */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function logDir(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-r6-"));
  dirs.push(dir);
  writeFileSync(join(dir, "s.jsonl"), lines.join("\n"), "utf8");
  return dir;
}
const claudeRaw = (ts: string, id: string, usage: Record<string, unknown>) =>
  JSON.stringify({ type: "assistant", timestamp: ts, requestId: id, message: { id, model: "claude-sonnet-4-5", usage } });
const claudeOf = (dir: string) => auditLocalLogs({ path: dir, minPromptTokens: 1_000 }).sources.find((x) => x.source === "claude")!;
const at = (i: number) => `2026-12-17T10:00:0${i}Z`;

describe("S01: complementary TTL buckets that together exceed the aggregate", () => {
  const base = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, output_tokens: 5 };
  const a = { ...base, cache_creation: { ephemeral_5m_input_tokens: 4_000 } };
  const b = { ...base, cache_creation: { ephemeral_1h_input_tokens: 4_000 } };

  it("both orders: no 18,000-token prompt is manufactured; the request is unmeasured", () => {
    for (const order of [[a, b], [b, a]]) {
      const s = claudeOf(logDir(order.map((u, i) => claudeRaw(at(i), "r1", u))));
      expect(s.totalPromptTokens).toBe(0);
      expect(s.requests).toBe(0);
      expect(s.unmeasuredRequests).toBe(1);
    }
  });

  it("a third agreeing copy does not bring the measurement back", () => {
    const s = claudeOf(logDir([a, b, base].map((u, i) => claudeRaw(at(i), "r1", u))));
    expect(s.requests).toBe(0);
    expect(s.unmeasuredRequests).toBe(1);
  });

  it("complementary buckets that add up to the aggregate are still merged", () => {
    const c = { ...base, cache_creation: { ephemeral_5m_input_tokens: 1_000 } };
    const d = { ...base, cache_creation: { ephemeral_1h_input_tokens: 3_000 } };
    const s = claudeOf(logDir([c, d].map((u, i) => claudeRaw(at(i), "r1", u))));
    expect(s.requests).toBe(1);
    expect(s.totalPromptTokens).toBe(14_000);
    expect(s.cacheWrite1hTokens).toBe(3_000);
  });

  it("a single copy whose split already exceeds its aggregate keeps its billed prompt", () => {
    const own = { ...base, cache_creation: { ephemeral_5m_input_tokens: 3_000, ephemeral_1h_input_tokens: 3_000 } };
    const s = claudeOf(logDir([claudeRaw(at(0), "r1", own)]));
    expect(s.requests).toBe(1);
    expect(s.totalPromptTokens).toBe(16_000);
  });
});

describe("F03: a later output-only copy carries the final output", () => {
  const measured = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, output_tokens: 10 };
  const outputOnly = { output_tokens: 1_000 };

  it("both orders keep the 1,000 output tokens", () => {
    for (const order of [[measured, outputOnly], [outputOnly, measured]]) {
      const s = claudeOf(logDir(order.map((u, i) => claudeRaw(at(i), "r1", u))));
      expect(s.requests).toBe(1);
      expect(s.outputTokens).toBe(1_000);
      expect(s.totalPromptTokens).toBe(14_000);
    }
  });

  it("an output-only request on its own stays unmeasured", () => {
    const s = claudeOf(logDir([claudeRaw(at(0), "r1", outputOnly), claudeRaw(at(1), "r1", { output_tokens: 2_000 })]));
    expect(s.requests).toBe(0);
    expect(s.unmeasuredRequests).toBe(1);
    expect(s.outputTokens).toBe(0);
  });
});
