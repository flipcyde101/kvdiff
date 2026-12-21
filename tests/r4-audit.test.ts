import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs } from "../src/audit/logs.js";

/** Fourth review, R05, D04, R12, M4 and N05: offline log audit measurement cases. */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function logDir(files: Record<string, string[]>): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-r4-"));
  dirs.push(dir);
  for (const [name, lines] of Object.entries(files)) writeFileSync(join(dir, name), lines.join("\n"), "utf8");
  return dir;
}

const claudeRaw = (ts: string, id: string, usage: Record<string, unknown>, model = "claude-sonnet-4-5") =>
  JSON.stringify({ type: "assistant", timestamp: ts, requestId: id, message: { id, model, usage } });
const turnContext = (ts: string, model: string) => JSON.stringify({ timestamp: ts, type: "turn_context", payload: { model } });
function tokenCount(ts: string, last: Record<string, number>, totalInput: number): string {
  return JSON.stringify({
    timestamp: ts,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { last_token_usage: { output_tokens: 5, ...last }, total_token_usage: { input_tokens: totalInput, cached_input_tokens: 0, output_tokens: 5, total_tokens: totalInput } },
    },
  });
}
const codexOf = (dir: string) => auditLocalLogs({ path: dir, minPromptTokens: 1_000 }).sources.find((x) => x.source === "codex")!;
const claudeOf = (dir: string) => auditLocalLogs({ path: dir, minPromptTokens: 1_000 }).sources.find((x) => x.source === "claude")!;

describe("R05: equal timestamps keep the unmeasured marker in arrival order", () => {
  it("a measured, an unmeasured and a measured request in the same second", () => {
    const ts = "2026-12-17T10:00:00Z";
    const dir = logDir({
      "c.jsonl": [
        turnContext(ts, "gpt-5.4"),
        tokenCount(ts, { input_tokens: 100_000, cached_input_tokens: 90_000 }, 100_000),
        tokenCount(ts, { input_tokens: 2_000 }, 102_000),
        tokenCount(ts, { input_tokens: 100_000, cached_input_tokens: 0 }, 202_000),
      ],
    });
    const s = codexOf(dir);
    expect(s.unmeasuredRequests).toBe(1);
    expect(s.followupsChecked).toBe(0);
    expect(s.lostEvents).toBe(0);
  });
});

describe("D04: a delayed duplicate keeps its own request's model", () => {
  it("Claude copies naming different models leave the model unknown", () => {
    const u = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 0, output_tokens: 5 };
    const dir = logDir({
      "s.jsonl": [
        claudeRaw("2026-12-17T10:00:00Z", "r1", { input_tokens: 1_000, output_tokens: 1 }, "claude-sonnet-4-5"),
        claudeRaw("2026-12-17T10:00:01Z", "r1", u, "claude-opus-4-5"),
      ],
    });
    const s = claudeOf(dir);
    expect(s.requests).toBe(1);
    expect(s.unpricedRequests).toBe(1);
  });

  it("partial copy under model A, context switches to B, complete copy arrives", () => {
    const dir = logDir({
      "c.jsonl": [
        turnContext("2026-12-17T10:00:00Z", "gpt-5.4"),
        tokenCount("2026-12-17T10:00:01Z", { input_tokens: 50_000 }, 50_000),
        turnContext("2026-12-17T10:00:02Z", "mystery-model-x"),
        tokenCount("2026-12-17T10:00:03Z", { input_tokens: 50_000, cached_input_tokens: 40_000 }, 50_000),
      ],
    });
    const report = auditLocalLogs({ path: dir, minPromptTokens: 1_000 });
    const s = report.sources.find((x) => x.source === "codex")!;
    expect(s.requests).toBe(1);
    // The request was made under gpt-5.4: it is priced as that model, never as the later context's.
    expect(s.unpricedModels).not.toContain("mystery-model-x");
    expect(s.pricedRequests).toBe(1);
  });
});

describe("R12: the richer copy of a request wins in either order", () => {
  it("Codex: a copy without a write count does not block a later copy with one", () => {
    const dir = logDir({
      "c.jsonl": [
        turnContext("2026-12-17T10:00:00Z", "gpt-5.4"),
        tokenCount("2026-12-17T10:00:01Z", { input_tokens: 50_000, cached_input_tokens: 40_000 }, 50_000),
        tokenCount("2026-12-17T10:00:02Z", { input_tokens: 50_000, cached_input_tokens: 40_000, cache_write_input_tokens: 10_000 }, 50_000),
      ],
    });
    const s = codexOf(dir);
    expect(s.requests).toBe(1);
    expect(s.cacheWriteTokens).toBe(10_000);
  });

  it("Claude: a poorer later copy does not replace a richer measured one", () => {
    const rich = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 3_000 }, output_tokens: 10 };
    const poor = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, output_tokens: 10 };
    const dir = logDir({ "s.jsonl": [claudeRaw("2026-12-17T10:00:00Z", "r1", rich), claudeRaw("2026-12-17T10:00:01Z", "r1", poor)] });
    const s = claudeOf(dir);
    expect(s.requests).toBe(1);
    expect(s.cacheWrite1hTokens).toBe(3_000);
  });
});

describe("M4: partial Claude usage is unmeasured, not dropped or zero-filled", () => {
  it("an output-only usage record is an unmeasured request", () => {
    const s = claudeOf(logDir({ "s.jsonl": [claudeRaw("2026-12-17T10:00:00Z", "r1", { output_tokens: 12 })] }));
    expect(s.unmeasuredRequests).toBe(1);
  });

  it("missing ordinary input beside measured cache counters is unmeasured", () => {
    const s = claudeOf(
      logDir({ "s.jsonl": [claudeRaw("2026-12-17T10:00:00Z", "r1", { cache_read_input_tokens: 9_000, cache_creation_input_tokens: 0, output_tokens: 3 })] })
    );
    expect(s.requests).toBe(0);
    expect(s.unmeasuredRequests).toBe(1);
  });
});

describe("N05: the auditor compares effective prompts", () => {
  it("a write split larger than the aggregate raises the prompt the next request is compared with", () => {
    // Reported aggregate 60,000 but buckets total 100,000: the effective prompt is 111,000.
    const a = { input_tokens: 1_000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 60_000, cache_creation: { ephemeral_5m_input_tokens: 100_000, ephemeral_1h_input_tokens: 0 }, output_tokens: 5 };
    const b = { input_tokens: 101_000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 0, output_tokens: 5 };
    const s = claudeOf(logDir({ "s.jsonl": [claudeRaw("2026-12-17T10:00:00Z", "a", a), claudeRaw("2026-12-17T10:00:10Z", "b", b)] }));
    expect(s.totalPromptTokens).toBe(111_000 + 111_000);
    expect(s.lostEvents).toBe(1);
    expect(s.lostTokens).toBe(101_000);
  });
});
