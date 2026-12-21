import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs } from "../src/audit/logs.js";

/**
 * Astra B11-02: the copies of one request are settled in one linear pass. Comparing every pair of
 * sparse copies was quadratic (100,000 compatible copies made five billion comparisons), and
 * spreading every copy into one Object.assign call can exceed the engine's argument limit.
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const claudeRaw = (ts: string, id: string, usage: Record<string, unknown>) =>
  JSON.stringify({ type: "assistant", timestamp: ts, requestId: id, message: { id, model: "claude-sonnet-4-5", usage } });
function audit(lines: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-b1102-"));
  dirs.push(dir);
  writeFileSync(join(dir, "s.jsonl"), lines.join("\n"), "utf8");
  return auditLocalLogs({ path: dir, minPromptTokens: 1_000 }).sources.find((x) => x.source === "claude")!;
}

const N = 150_000;
const measured = { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_5m_input_tokens: 4_000 }, output_tokens: 10 };
const sparse = { input_tokens: 1_000, cache_creation: { ephemeral_5m_input_tokens: 4_000 }, output_tokens: 20 };
const next = { input_tokens: 500, cache_read_input_tokens: 14_000, cache_creation_input_tokens: 0, output_tokens: 5 };

function lines(extra: Record<string, unknown>[] = []): string[] {
  const out = [claudeRaw("2026-12-18T10:00:00Z", "r1", measured)];
  const copy = claudeRaw("2026-12-18T10:00:01Z", "r1", sparse);
  for (let i = 0; i < N; i++) out.push(copy);
  for (const u of extra) out.push(claudeRaw("2026-12-18T10:00:02Z", "r1", u));
  out.push(claudeRaw("2026-12-18T10:00:30Z", "r2", next));
  return out;
}

describe("B11-02: many copies of one request settle in linear time", () => {
  it("150,000 compatible sparse copies beside a measured one: measured, quickly", () => {
    const started = Date.now();
    const s = audit(lines());
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(s.requests).toBe(2);
    expect(s.unmeasuredRequests).toBe(0);
    expect(s.outputTokens).toBe(20 + 5);
  }, 30_000);

  it("the same followed by one contradictory copy: that request is unmeasured, the next still measured", () => {
    const s = audit(lines([{ ...sparse, cache_creation_input_tokens: 3_000 }]));
    expect(s.requests).toBe(1);
    expect(s.unmeasuredRequests).toBe(1);
    expect(s.outputTokens).toBe(5);
  }, 30_000);
});
