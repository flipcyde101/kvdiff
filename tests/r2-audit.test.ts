import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLocalLogs, formatLogAuditReport, LOG_AUDIT_SCHEMA_VERSION } from "../src/audit/logs.js";

/** Test hooks on node:fs: called before the real statSync / readFileSync. */
const hooks: { stat?: (p: string) => void; read?: (p: string) => void } = {};
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    statSync: ((p: string, o?: unknown) => {
      hooks.stat?.(String(p));
      return (real.statSync as (p: string, o?: unknown) => unknown)(p, o);
    }) as typeof real.statSync,
    readFileSync: ((p: string, o?: unknown) => {
      hooks.read?.(String(p));
      return (real.readFileSync as (p: string, o?: unknown) => unknown)(p, o);
    }) as typeof real.readFileSync,
  };
});

const dirs: string[] = [];
afterEach(() => {
  hooks.stat = undefined;
  hooks.read = undefined;
  vi.restoreAllMocks();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function logDir(files: Record<string, string[]>): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-audit-r2-"));
  dirs.push(dir);
  for (const [name, lines] of Object.entries(files)) writeFileSync(join(dir, name), lines.join("\n"), "utf8");
  return dir;
}

const claude = (ts: string, id: string, usage: Record<string, number>, model = "claude-sonnet-4-5") =>
  JSON.stringify({ type: "assistant", timestamp: ts, requestId: id, message: { id, model, usage: { output_tokens: 10, ...usage } } });

const turnContext = (ts: string, model?: unknown) => JSON.stringify({ timestamp: ts, type: "turn_context", payload: model === undefined ? {} : { model } });
let total = 0;
const tokenCount = (ts: string, input: number, cached?: number) => {
  total += input;
  const last: Record<string, number> = { input_tokens: input, output_tokens: 5, total_tokens: input + 5 };
  if (cached !== undefined) last.cached_input_tokens = cached;
  return JSON.stringify({
    timestamp: ts,
    type: "event_msg",
    payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 5, total_tokens: total } } },
  });
};

describe("audit schema 4", () => {
  it("bumps the report version for the new fields and causes", () => {
    expect(LOG_AUDIT_SCHEMA_VERSION).toBe(4);
  });
});

describe("N14 / M14: unknown or stale models never get a definite cause", () => {
  it("two requests without a model are an unknown-model miss, not a rapid same-model miss", () => {
    const dir = logDir({ "c.jsonl": [tokenCount("2026-12-17T10:00:00Z", 20_000, 0), tokenCount("2026-12-17T10:00:10Z", 21_000, 0)] });
    const s = auditLocalLogs({ path: dir, minPromptTokens: 1_000 }).sources.find((x) => x.source === "codex")!;
    expect(Object.keys(s.byCause)).toEqual(["UNKNOWN_MODEL"]);
  });

  it("an unusable turn_context clears the previous model instead of carrying it on", () => {
    const dir = logDir({
      "c.jsonl": [
        turnContext("2026-12-17T10:00:00Z", "gpt-5.4"),
        tokenCount("2026-12-17T10:00:01Z", 20_000, 0),
        turnContext("2026-12-17T10:00:05Z", ""),
        tokenCount("2026-12-17T10:00:06Z", 21_000, 0),
        '{"type":"turn_context", broken',
        tokenCount("2026-12-17T10:00:09Z", 22_000, 0),
      ],
    });
    const s = auditLocalLogs({ path: dir, minPromptTokens: 1_000 }).sources.find((x) => x.source === "codex")!;
    expect(s.byCause.MODEL_CHANGED).toBeUndefined();
    expect(s.byCause.RAPID_SAME_MODEL_MISS).toBeUndefined();
    expect(s.byCause.UNKNOWN_MODEL.events).toBe(2);
    expect(s.unpricedModels).toEqual(["(unknown)"]);
  });

  it("counts a default location that exists but cannot be read as skipped", () => {
    hooks.stat = (p) => {
      if (p.includes(".codex")) throw Object.assign(new Error("denied"), { code: "EACCES" });
    };
    const empty = logDir({});
    const report = auditLocalLogs({ claudeDir: empty });
    expect(report.scan.filesSkipped).toBe(1);
    expect(report.scan.skippedFiles[0].code).toBe("EACCES");
  });
});

describe("M4: rows missing a cache counter are unmeasured, not zero", () => {
  it("leaves them out of totals, hit rate and losses, and counts them", () => {
    const dir = logDir({
      "s.jsonl": [
        claude("2026-12-17T10:00:00Z", "a", { input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 20_000 }),
        // No cache counters at all: cannot be read as a 0% hit.
        claude("2026-12-17T10:00:05Z", "b", { input_tokens: 22_000 }),
        claude("2026-12-17T10:00:09Z", "c", { input_tokens: 500, cache_read_input_tokens: 21_000, cache_creation_input_tokens: 600 }),
      ],
      "c.jsonl": [turnContext("2026-12-17T10:00:00Z", "gpt-5.4"), tokenCount("2026-12-17T10:00:01Z", 20_000)],
    });
    const report = auditLocalLogs({ path: dir, minPromptTokens: 1_000 });
    const c = report.sources.find((x) => x.source === "claude")!;
    expect(c.requests).toBe(2);
    expect(c.unmeasuredRequests).toBe(1);
    expect(c.totalPromptTokens).toBe(21_000 + 22_100);
    expect(c.lostEvents).toBe(0);
    const codex = report.sources.find((x) => x.source === "codex")!;
    expect(codex.requests).toBe(0);
    expect(codex.unmeasuredRequests).toBe(1);
    expect(codex.weightedCacheHitRate).toBeNull();
    const text = formatLogAuditReport(report);
    expect(text).toContain("1 request(s) without cache counters left out");
    expect(text).toContain("Cache hit: n/a");
  });
});

describe("N12: files are parsed one at a time", () => {
  it("reads each file only when it is about to be parsed", () => {
    const dir = logDir({
      "a.jsonl": [claude("2026-12-17T10:00:00Z", "a", { input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })],
      "b.jsonl": [claude("2026-12-17T10:00:00Z", "b", { input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })],
    });
    const order: string[] = [];
    const realSplit = String.prototype.split;
    hooks.read = (p) => order.push(`read ${p.slice(-7)}`);
    vi.spyOn(String.prototype, "split").mockImplementation(function (this: string, ...args: unknown[]) {
      if (this.includes('"usage"')) order.push("parse");
      return (realSplit as (...a: unknown[]) => string[]).apply(this, args);
    } as typeof String.prototype.split);
    auditLocalLogs({ claudeDir: dir, codexDir: logDir({}) });
    expect(order.slice(0, 4)).toEqual(["read a.jsonl", "parse", "read b.jsonl", "parse"]);
  });
});
