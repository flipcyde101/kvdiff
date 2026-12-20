import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs } from "../src/audit/logs.js";

/** Fifth review, F02, F03 and M4: offline duplicate reconciliation and zero-prompt records. */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function logDir(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-r5-"));
  dirs.push(dir);
  writeFileSync(join(dir, "s.jsonl"), lines.join("\n"), "utf8");
  return dir;
}
const claudeRaw = (ts: string, id: string, usage: Record<string, unknown>, model = "claude-sonnet-4-5") =>
  JSON.stringify({ type: "assistant", timestamp: ts, requestId: id, message: { id, model, usage } });
const claudeOf = (dir: string) => auditLocalLogs({ path: dir, minPromptTokens: 1_000 }).sources.find((x) => x.source === "claude")!;
const full = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 0, output_tokens: 5 };

describe("F02: once copies of a request name different models, it stays unpriced", () => {
  it("three measured copies naming models A, B and A", () => {
    const s = claudeOf(
      logDir([
        claudeRaw("2026-12-17T10:00:00Z", "r1", full, "claude-sonnet-4-5"),
        claudeRaw("2026-12-17T10:00:01Z", "r1", full, "claude-opus-4-5"),
        claudeRaw("2026-12-17T10:00:02Z", "r1", { ...full, output_tokens: 9 }, "claude-sonnet-4-5"),
      ])
    );
    expect(s.requests).toBe(1);
    expect(s.unpricedRequests).toBe(1);
    expect(s.pricedRequests).toBe(0);
  });

  it("conflicting partial copies followed by a complete copy", () => {
    const s = claudeOf(
      logDir([
        claudeRaw("2026-12-17T10:00:00Z", "r1", { output_tokens: 1 }, "claude-sonnet-4-5"),
        claudeRaw("2026-12-17T10:00:01Z", "r1", { output_tokens: 2 }, "claude-opus-4-5"),
        claudeRaw("2026-12-17T10:00:02Z", "r1", full, "claude-sonnet-4-5"),
      ])
    );
    expect(s.requests).toBe(1);
    expect(s.pricedRequests).toBe(0);
  });

  it("a poorer copy cannot reverse the conflict either", () => {
    const rich = { ...full, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } };
    const s = claudeOf(
      logDir([
        claudeRaw("2026-12-17T10:00:00Z", "r1", rich, "claude-sonnet-4-5"),
        claudeRaw("2026-12-17T10:00:01Z", "r1", rich, "claude-opus-4-5"),
        claudeRaw("2026-12-17T10:00:02Z", "r1", { ...full, output_tokens: 1 }, "claude-sonnet-4-5"),
      ])
    );
    expect(s.pricedRequests).toBe(0);
  });
});

describe("F03: compatible copies are reconciled field by field", () => {
  it("the detailed TTL split of the earlier copy and the final output of the later one are both kept", () => {
    const early = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 3_000 }, output_tokens: 10 };
    const late = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, output_tokens: 1_000 };
    for (const order of [[early, late], [late, early]]) {
      const s = claudeOf(logDir(order.map((u, i) => claudeRaw(`2026-12-17T10:00:0${i}Z`, "r1", u))));
      expect(s.requests).toBe(1);
      expect(s.cacheWrite1hTokens).toBe(3_000);
      expect(s.outputTokens).toBe(1_000);
    }
  });

  it("copies whose prompt counters contradict each other are not a measurement", () => {
    const s = claudeOf(
      logDir([
        claudeRaw("2026-12-17T10:00:00Z", "r1", full),
        claudeRaw("2026-12-17T10:00:01Z", "r1", { ...full, cache_read_input_tokens: 2_000 }),
      ])
    );
    expect(s.requests).toBe(0);
    expect(s.unmeasuredRequests).toBe(1);
  });
});

describe("M4: zero prompt counters with output are an unmeasured request, not dropped", () => {
  it("the marker survives and interrupts the comparison between the measured requests around it", () => {
    const big = { input_tokens: 1_000, cache_read_input_tokens: 99_000, cache_creation_input_tokens: 0, output_tokens: 5 };
    const cold = { input_tokens: 100_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 };
    const s = claudeOf(
      logDir([
        claudeRaw("2026-12-17T10:00:00Z", "r1", big),
        claudeRaw("2026-12-17T10:00:01Z", "r2", { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 12 }),
        claudeRaw("2026-12-17T10:00:02Z", "r3", cold),
      ])
    );
    expect(s.unmeasuredRequests).toBe(1);
    expect(s.lostEvents).toBe(0);
  });
});
