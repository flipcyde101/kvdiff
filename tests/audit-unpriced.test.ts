import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs, formatLogAuditReport, LOG_AUDIT_SCHEMA_VERSION } from "../src/audit/logs.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function logDir(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-h3-"));
  dirs.push(dir);
  writeFileSync(join(dir, "s.jsonl"), lines.join("\n"), "utf8");
  return dir;
}

function claude(ts: string, id: string, model: string, input: number, read: number, write: number): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: ts,
    requestId: id,
    message: {
      id,
      model,
      usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 10 },
    },
  });
}

describe("H3: offline audit totals keep unknown prices unknown", () => {
  it("is schema version 3", () => {
    expect(LOG_AUDIT_SCHEMA_VERSION).toBe(3);
  });

  it("a fully unpriced source has null dollar estimates and 0% coverage", () => {
    const dir = logDir([
      claude("2026-12-17T10:00:00Z", "a", "claude-3-haiku-20240307", 1_000, 0, 20_000),
      // Same stream, rapid miss: a loss event whose dollars cannot be stated.
      claude("2026-12-17T10:00:05Z", "b", "claude-3-haiku-20240307", 21_000, 0, 0),
    ]);
    const report = auditLocalLogs({ path: dir, minPromptTokens: 1_000 });
    const s = report.sources[0];
    expect(s.requests).toBe(2);
    expect(s.pricedRequests).toBe(0);
    expect(s.unpricedRequests).toBe(2);
    expect(s.priceCoverage).toBe(0);
    expect(s.estimatedInputCostUsd).toBeNull();
    expect(s.estimatedCacheReadCostUsd).toBeNull();
    expect(s.estimatedCacheWriteCostUsd).toBeNull();
    expect(s.estimatedUncachedInputCostUsd).toBeNull();
    expect(s.lostEvents).toBe(1);
    expect(s.lostTokens).toBe(21_000);
    expect(s.unpricedLossEvents).toBe(1);
    expect(s.estimatedWastedUsd).toBeNull();
    expect(s.byCause.RAPID_SAME_MODEL_MISS).toMatchObject({ events: 1, unpricedEvents: 1, estimatedWastedUsd: null });

    const text = formatLogAuditReport(report);
    expect(text).toContain("Est. input spend: price unknown (2 requests without a verified price)");
    expect(text).toContain("est. price unknown");
    expect(text).not.toMatch(/\$0\.00/);
  });

  it("a mixed source reports the known part, the unpriced count and coverage", () => {
    const dir = logDir([
      claude("2026-12-17T10:00:00Z", "a", "claude-sonnet-4-5", 1_000, 0, 20_000),
      claude("2026-12-17T10:00:05Z", "b", "claude-sonnet-4-5", 1_000, 0, 20_000),
      claude("2026-12-17T10:00:09Z", "c", "claude-3-haiku-20240307", 500, 0, 0),
    ]);
    const s = auditLocalLogs({ path: dir, minPromptTokens: 1_000 }).sources[0];
    expect(s.pricedRequests).toBe(2);
    expect(s.unpricedRequests).toBe(1);
    expect(s.priceCoverage).toBeCloseTo(2 / 3, 10);
    // 2 x (1,000 uncached at $3 + 20,000 5m writes at $3.75) per 1M
    expect(s.estimatedInputCostUsd).toBeCloseTo(2 * (0.003 + 0.075), 10);
    // The second Sonnet request is a priced loss: 21,000 prefix tokens re-written.
    expect(s.unpricedLossEvents).toBe(0);
    expect(s.estimatedWastedUsd).not.toBeNull();
    const text = formatLogAuditReport(auditLocalLogs({ path: dir, minPromptTokens: 1_000 }));
    expect(text).toContain("for 2 of 3 requests (67% priced)");
  });
});
