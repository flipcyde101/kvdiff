import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs, formatLogAuditReport } from "../src/audit/logs.js";

/**
 * Neon T15: a source whose requests are all unmeasured has no input spend to estimate, which is not
 * a missing price: the report says so instead of "price unknown (0 requests without a verified price)".
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const claudeLine = (id: string, usage: Record<string, unknown>) =>
  JSON.stringify({ type: "assistant", timestamp: "2026-12-18T10:00:01Z", requestId: id, message: { id, model: "claude-sonnet-4-5", usage } });

function report(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-t15-"));
  dirs.push(dir);
  writeFileSync(join(dir, "s.jsonl"), lines.join("\n"), "utf8");
  return formatLogAuditReport(auditLocalLogs({ path: dir, minPromptTokens: 1 }));
}

describe("T15: no measured requests", () => {
  it("says there is nothing to price", () => {
    const text = report([claudeLine("a", { input_tokens: 1_000, output_tokens: 5 }), claudeLine("b", { input_tokens: 2_000, output_tokens: 5 })]);
    expect(text).toMatch(/Est\. input spend: n\/a \(no measured requests\)/);
    expect(text).not.toMatch(/0 requests without a verified price/);
  });

  it("control: an unpriced measured request still reads price unknown", () => {
    const text = report([
      JSON.stringify({ type: "assistant", timestamp: "2026-12-18T10:00:01Z", requestId: "c", message: { id: "c", model: "claude-unreleased-9", usage: { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 0, output_tokens: 5 } } }),
    ]);
    expect(text).toMatch(/price unknown \(1 requests without a verified price\)/);
  });
});
