import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs, formatLogAuditReport } from "../src/audit/logs.js";

/**
 * Seventh review, N36: the text report said every request whose price rests on an assumption was
 * "priced with an inferred cache-write TTL split", also for Codex requests whose assumption is a
 * cache-write premium the log does not report. The report now counts requests per assumption and
 * names them.
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function logDir(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-r7n-"));
  dirs.push(dir);
  writeFileSync(join(dir, "log.jsonl"), lines.join("\n"), "utf8");
  return dir;
}
const at = (i: number) => `2026-12-17T10:00:0${i}Z`;
const turnContext = (ts: string, model: string) => JSON.stringify({ timestamp: ts, type: "turn_context", payload: { model } });
const tokenCount = (ts: string, last: Record<string, number>, totalInput: number) =>
  JSON.stringify({
    timestamp: ts, type: "event_msg",
    payload: { type: "token_count", info: { last_token_usage: { output_tokens: 500, ...last }, total_token_usage: { input_tokens: totalInput, cached_input_tokens: 0, output_tokens: 500, total_tokens: totalInput } } },
  });
const claudeRaw = (ts: string, id: string, usage: Record<string, unknown>) =>
  JSON.stringify({ type: "assistant", timestamp: ts, requestId: id, message: { id, model: "claude-sonnet-4-5", usage } });

describe("N36: the audit report names the assumption a price rests on", () => {
  it("Codex without a write count on a model with a write premium: not a TTL split", () => {
    const report = auditLocalLogs({
      path: logDir([turnContext(at(0), "gpt-6.3-astra"), tokenCount(at(1), { input_tokens: 100_000, cached_input_tokens: 20_000 }, 100_000)]),
      minPromptTokens: 1_000,
    });
    const s = report.sources.find((x) => x.source === "codex")!;
    expect(s.costUncertainRequests).toBe(1);
    expect(s.costUncertainReasons).toEqual({ CACHE_WRITE_UNREPORTED: 1 });
    const text = formatLogAuditReport(report);
    expect(text).not.toMatch(/TTL split/);
    expect(text).toContain("Note: 1 request(s) priced on an assumption: cache-write premium not reported (1).");
  });

  it("Claude with one TTL bucket: the inferred split, named and counted", () => {
    const usage = { input_tokens: 1_000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 100_000, output_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: 20_000 } };
    const report = auditLocalLogs({ path: logDir([claudeRaw(at(0), "r1", usage), claudeRaw(at(1), "r2", usage)]), minPromptTokens: 1_000 });
    const s = report.sources.find((x) => x.source === "claude")!;
    expect(s.costUncertainRequests).toBe(2);
    expect(s.costUncertainReasons).toEqual({ CACHE_WRITE_SPLIT_INFERRED: 2 });
    expect(formatLogAuditReport(report)).toContain("Note: 2 request(s) priced on an assumption: cache-write 5m/1h split inferred (2).");
  });

  it("no assumption: no note and an empty count", () => {
    const usage = { input_tokens: 1_000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 4_000, output_tokens: 5 };
    const report = auditLocalLogs({ path: logDir([claudeRaw(at(0), "r1", usage)]), minPromptTokens: 1_000 });
    const s = report.sources.find((x) => x.source === "claude")!;
    expect(s.costUncertainRequests).toBe(0);
    expect(s.costUncertainReasons).toEqual({});
    expect(formatLogAuditReport(report)).not.toMatch(/priced on an assumption/);
  });
});
