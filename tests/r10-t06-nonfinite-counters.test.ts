import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs } from "../src/audit/logs.js";

/**
 * Neon T06: JSON.parse reads 1e309 as Infinity and -1e309 as -Infinity. Such a count is no count, as
 * a negative one is, wherever it sits (a TTL bucket included): the request is unmeasured, never
 * measured with the counter read as 0, and never dropped.
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function audit(lines: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-t06-"));
  dirs.push(dir);
  writeFileSync(join(dir, "s.jsonl"), lines.join("\n"), "utf8");
  return auditLocalLogs({ path: dir, minPromptTokens: 1 }).sources;
}
const claudeLine = (usage: string) =>
  `{"type":"assistant","timestamp":"2026-12-18T10:00:01Z","requestId":"r1","message":{"id":"m1","model":"claude-sonnet-4-5","usage":${usage}}}`;
const codexLines = (last: string) => [
  JSON.stringify({ type: "turn_context", timestamp: "2026-12-18T10:00:00Z", payload: { model: "gpt-5.4" } }),
  `{"type":"event_msg","timestamp":"2026-12-18T10:00:01Z","payload":{"type":"token_count","info":{"last_token_usage":${last},"total_token_usage":{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":50,"total_tokens":1050}}}}`,
];
const outcome = (s: { requests: number; unmeasuredRequests: number } | undefined) => ({ requests: s?.requests, unmeasuredRequests: s?.unmeasuredRequests });
const unmeasured = { requests: 0, unmeasuredRequests: 1 };

describe("T06: a non-finite counter makes the request unmeasured", () => {
  it("Claude: an infinite TTL bucket, write aggregate, output or input", () => {
    for (const usage of [
      '{"input_tokens":1000,"cache_read_input_tokens":9000,"cache_creation_input_tokens":500,"cache_creation":{"ephemeral_5m_input_tokens":-1e309},"output_tokens":50}',
      '{"input_tokens":1000,"cache_read_input_tokens":9000,"cache_creation_input_tokens":500,"cache_creation":{"ephemeral_1h_input_tokens":1e309},"output_tokens":50}',
      '{"input_tokens":1000,"cache_read_input_tokens":9000,"cache_creation_input_tokens":1e309,"output_tokens":50}',
      '{"input_tokens":1000,"cache_read_input_tokens":9000,"cache_creation_input_tokens":500,"output_tokens":1e309}',
      '{"input_tokens":1e309,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":0}',
    ]) {
      expect(outcome(audit([claudeLine(usage)]).find((s) => s.source === "claude")), usage).toEqual(unmeasured);
    }
  });

  it("Codex: an infinite write, read, output or input count", () => {
    for (const last of [
      '{"input_tokens":1000,"cached_input_tokens":800,"cache_write_input_tokens":1e309,"output_tokens":50}',
      '{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":1e309}',
      '{"input_tokens":1000,"cached_input_tokens":-1e309,"output_tokens":50}',
      '{"input_tokens":1e309,"cached_input_tokens":800,"output_tokens":50}',
    ]) {
      expect(outcome(audit(codexLines(last)).find((s) => s.source === "codex")), last).toEqual(unmeasured);
    }
  });

  it("control: finite counters stay measured", () => {
    expect(outcome(audit([claudeLine('{"input_tokens":1000,"cache_read_input_tokens":9000,"cache_creation_input_tokens":500,"output_tokens":50}')]).find((s) => s.source === "claude"))).toEqual({ requests: 1, unmeasuredRequests: 0 });
    expect(outcome(audit(codexLines('{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":50}')).find((s) => s.source === "codex"))).toEqual({ requests: 1, unmeasuredRequests: 0 });
  });
});
