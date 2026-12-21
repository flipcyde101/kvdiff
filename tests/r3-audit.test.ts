import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs } from "../src/audit/logs.js";

/** R05, R12, R14 and M4 (third review): offline log audit measurement cases. */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function logDir(files: Record<string, string[]>): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-r3-"));
  dirs.push(dir);
  for (const [name, lines] of Object.entries(files)) writeFileSync(join(dir, name), lines.join("\n"), "utf8");
  return dir;
}

const claude = (ts: string, id: string, usage: Record<string, unknown>, model = "claude-sonnet-4-5") =>
  JSON.stringify({ type: "assistant", timestamp: ts, requestId: id, message: { id, model, usage: { output_tokens: 10, ...usage } } });
const turnContext = (ts: string, model: string) => JSON.stringify({ timestamp: ts, type: "turn_context", payload: { model } });
let total = 0;
function tokenCount(ts: string, input: number, cached?: number, totals?: { input: number }): string {
  total += input;
  const last: Record<string, number> = { input_tokens: input, output_tokens: 5, total_tokens: input + 5 };
  if (cached !== undefined) last.cached_input_tokens = cached;
  const t = totals?.input ?? total;
  return JSON.stringify({
    timestamp: ts,
    type: "event_msg",
    payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: { input_tokens: t, cached_input_tokens: 0, output_tokens: 5, total_tokens: t } } },
  });
}
const codexOf = (dir: string) => auditLocalLogs({ path: dir, minPromptTokens: 1_000 }).sources.find((x) => x.source === "codex")!;
const claudeOf = (dir: string) => auditLocalLogs({ path: dir, minPromptTokens: 1_000 }).sources.find((x) => x.source === "claude")!;

describe("R05: an unmeasured request keeps its place in the stream", () => {
  it("no 100,000-token loss is invented across a small unmeasured request", () => {
    const dir = logDir({
      "c.jsonl": [
        turnContext("2026-12-17T10:00:00Z", "gpt-5.4"),
        tokenCount("2026-12-17T10:00:01Z", 100_000, 90_000),
        tokenCount("2026-12-17T10:00:05Z", 2_000),
        tokenCount("2026-12-17T10:00:09Z", 100_000, 0),
      ],
    });
    const s = codexOf(dir);
    expect(s.requests).toBe(2);
    expect(s.unmeasuredRequests).toBe(1);
    expect(s.lostEvents).toBe(0);
    expect(s.lostTokens).toBe(0);
    expect(s.followupsChecked).toBe(0);
  });

  it("the same for Claude Code logs", () => {
    const dir = logDir({
      "s.jsonl": [
        claude("2026-12-17T10:00:00Z", "a", { input_tokens: 1_000, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 9_000 }),
        claude("2026-12-17T10:00:05Z", "b", { input_tokens: 2_000 }),
        claude("2026-12-17T10:00:09Z", "c", { input_tokens: 100_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
      ],
    });
    const s = claudeOf(dir);
    expect(s.unmeasuredRequests).toBe(1);
    expect(s.lostEvents).toBe(0);
  });
});

describe("R12: one state per request, the more complete record wins in either order", () => {
  const partial = (ts: string) => claude(ts, "r1", { input_tokens: 5_000 });
  const complete = (ts: string) => claude(ts, "r1", { input_tokens: 5_000, cache_read_input_tokens: 15_000, cache_creation_input_tokens: 0 });
  for (const [label, lines] of [
    ["partial first", [partial("2026-12-17T10:00:00Z"), complete("2026-12-17T10:00:01Z")]],
    ["complete first", [complete("2026-12-17T10:00:00Z"), partial("2026-12-17T10:00:01Z")]],
  ] as const) {
    it(`Claude content blocks with matching IDs (${label})`, () => {
      const s = claudeOf(logDir({ "s.jsonl": [...lines] }));
      expect(s.requests).toBe(1);
      expect(s.unmeasuredRequests).toBe(0);
      expect(s.totalPromptTokens).toBe(20_000);
    });
  }

  it("a Codex record repeated with its counters after a partial copy", () => {
    const dir = logDir({
      "c.jsonl": [
        turnContext("2026-12-17T10:00:00Z", "gpt-5.4"),
        tokenCount("2026-12-17T10:00:01Z", 20_000, undefined, { input: 20_000 }),
        tokenCount("2026-12-17T10:00:01Z", 20_000, 15_000, { input: 20_000 }),
      ],
    });
    const s = codexOf(dir);
    expect(s.requests).toBe(1);
    expect(s.unmeasuredRequests).toBe(0);
  });
});

describe("R14: only a real turn_context event replaces the model", () => {
  it("an ordinary event that mentions turn_context does not clear the model", () => {
    const dir = logDir({
      "c.jsonl": [
        turnContext("2026-12-17T10:00:00Z", "gpt-5.4"),
        JSON.stringify({ timestamp: "2026-12-17T10:00:00Z", type: "response_item", payload: { message: "turn_context" } }),
        tokenCount("2026-12-17T10:00:01Z", 20_000, 0),
      ],
    });
    expect(codexOf(dir).unpricedModels).toEqual([]);
  });
});

describe("M4: offline Claude usage follows the live parser", () => {
  it("both TTL buckets without an aggregate are a measured write", () => {
    const dir = logDir({
      "s.jsonl": [
        claude("2026-12-17T10:00:00Z", "a", {
          input_tokens: 1_000,
          cache_read_input_tokens: 0,
          cache_creation: { ephemeral_5m_input_tokens: 4_000, ephemeral_1h_input_tokens: 6_000 },
        }),
      ],
    });
    const s = claudeOf(dir);
    expect(s.requests).toBe(1);
    expect(s.cacheWriteTokens).toBe(10_000);
    expect(s.totalPromptTokens).toBe(11_000);
  });

  it("a record with zero ordinary input, many reads and no write counter is counted as unmeasured", () => {
    const dir = logDir({ "s.jsonl": [claude("2026-12-17T10:00:00Z", "a", { input_tokens: 0, cache_read_input_tokens: 50_000 })] });
    const s = claudeOf(dir);
    expect(s.requests).toBe(0);
    expect(s.unmeasuredRequests).toBe(1);
  });
});

describe("N06: offline Codex usage without a write count is not an exact zero write", () => {
  it("a premium-bearing model's cost is counted as uncertain", () => {
    const dir = logDir({
      "c.jsonl": [turnContext("2026-12-17T10:00:00Z", "gpt-6.3-astra"), tokenCount("2026-12-17T10:00:01Z", 20_000, 0)],
    });
    const s = codexOf(dir);
    expect(s.pricedRequests).toBe(1);
    expect(s.costUncertainRequests).toBe(1);
  });
});
