import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditLocalLogs } from "../../src/audit/logs.js";
import { tempDir, useCleanups } from "./cleanup.js";

/** A function writing log lines to a new folder, removed after the test; it returns the folder. */
export function useLogDir(): (lines: string[], file?: string) => string {
  const cleanups = useCleanups();
  return (lines, file = "s.jsonl") => {
    const dir = tempDir(cleanups, "audit");
    writeFileSync(join(dir, file), lines.join("\n"), "utf8");
    return dir;
  };
}

/** Second `i` of the minute the audit fixtures are logged in. */
export const at = (i: number) => `2026-12-18T10:00:0${i}Z`;

/** One Claude Code log line: a copy of request `id` with this usage. */
export const claudeRaw = (ts: string, id: string, usage: Record<string, unknown>, model = "claude-sonnet-4-5") =>
  JSON.stringify({ type: "assistant", timestamp: ts, requestId: id, message: { id, model, usage } });

/** The Codex line naming the model, and one of its token counts; every count has the same cumulative totals. */
export const codexContext = JSON.stringify({ type: "turn_context", timestamp: at(0), payload: { model: "gpt-5.4" } });
export const codexCount = (i: number, last: Record<string, unknown>) =>
  JSON.stringify({
    type: "event_msg", timestamp: at(i),
    payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: { input_tokens: 500_000, cached_input_tokens: 40_000, output_tokens: 900, total_tokens: 500_900 } } },
  });

export const auditSource = (dir: string, source: "claude" | "codex") =>
  auditLocalLogs({ path: dir, minPromptTokens: 1_000 }).sources.find((x) => x.source === source)!;

/** The audit of one request logged as these copies, in this order (the file path is not part of it). */
export function useCopies() {
  const logDir = useLogDir();
  return {
    logDir,
    claudeOf: (copies: Array<Record<string, unknown>>) => auditSource(logDir(copies.map((u, i) => claudeRaw(at(i), "r1", u))), "claude"),
    codexOf: (copies: Array<Record<string, unknown>>) => auditSource(logDir([codexContext, ...copies.map((u, i) => codexCount(i + 1, u))]), "codex"),
  };
}

export function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}
