import { describe, it, expect, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Make any file whose name contains "unreadable" fail to read, as a permission error would.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((path: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
    if (String(path).includes("unreadable")) {
      const err = new Error(`EACCES: permission denied, open '${String(path)}'`) as NodeJS.ErrnoException;
      err.code = "EACCES";
      throw err;
    }
    return (actual.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});

const { auditLocalLogs, formatLogAuditReport, LogAuditError } = await import("../src/audit/logs.js");

function claudeLine(opts: { ts: string; id?: string; requestId?: string; input: number; read: number; write: number }): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: opts.ts,
    ...(opts.requestId ? { requestId: opts.requestId } : {}),
    message: {
      ...(opts.id ? { id: opts.id } : {}),
      model: "claude-sonnet-4-5",
      usage: {
        input_tokens: opts.input,
        cache_read_input_tokens: opts.read,
        cache_creation_input_tokens: opts.write,
        output_tokens: 10,
      },
    },
  });
}

describe("offline auditor keeps measurements honest (M14)", () => {
  const dirs: string[] = [];
  const tempDir = (): string => {
    const d = mkdtempSync(join(tmpdir(), "kvdiff-audit-m14-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("keeps Claude rows that lack both message and request IDs distinct", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "s.jsonl"),
      [
        claudeLine({ ts: "2026-12-17T10:00:00Z", input: 1_000, read: 0, write: 20_000 }),
        claudeLine({ ts: "2026-12-17T10:00:05Z", input: 500, read: 21_000, write: 0 }),
        // Claude Code repeats one API response per content block: same IDs must still dedupe.
        claudeLine({ ts: "2026-12-17T10:00:09Z", id: "m3", requestId: "r3", input: 100, read: 21_500, write: 0 }),
        claudeLine({ ts: "2026-12-17T10:00:09Z", id: "m3", requestId: "r3", input: 100, read: 21_500, write: 0 }),
      ].join("\n"),
      "utf8"
    );
    const claude = auditLocalLogs({ path: dir }).sources.find((s) => s.source === "claude")!;
    expect(claude.requests).toBe(3);
    expect(claude.totalPromptTokens).toBe(21_000 + 21_500 + 21_600);
    expect(claude.cacheReadTokens).toBe(21_000 + 21_500);
  });

  it("keeps Codex usage without a model context unknown instead of assigning gpt-5-codex", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "codex.jsonl"),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-17T10:00:05Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 30_000, cached_input_tokens: 28_000, output_tokens: 100 },
            total_token_usage: { input_tokens: 30_000, cached_input_tokens: 28_000, output_tokens: 100, total_tokens: 30_100 },
          },
        },
      }),
      "utf8"
    );
    const report = auditLocalLogs({ path: dir });
    const codex = report.sources.find((s) => s.source === "codex")!;
    expect(codex.requests).toBe(1);
    expect(codex.unpricedRequests).toBe(1);
    expect(codex.unpricedModels).toEqual(["(unknown)"]);
    expect(codex.estimatedInputCostUsd).toBeNull();
    expect(JSON.stringify(report)).not.toContain("gpt-5-codex");
    expect(formatLogAuditReport(report)).toContain("1 request(s) without a verified price");
  });

  it("raises a structured error for a missing explicit path", () => {
    const missing = join(tempDir(), "does-not-exist");
    let caught: unknown;
    try {
      auditLocalLogs({ path: missing });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LogAuditError);
    expect((caught as InstanceType<typeof LogAuditError>).code).toBe("AUDIT_PATH_NOT_FOUND");
    expect((caught as InstanceType<typeof LogAuditError>).path).toBe(missing);

    // Always pass both directories so the test never reads the real ~/.claude or ~/.codex logs.
    const empty = tempDir();
    expect(() => auditLocalLogs({ claudeDir: missing, codexDir: empty })).toThrow(LogAuditError);
    expect(() => auditLocalLogs({ claudeDir: empty, codexDir: missing })).toThrow(LogAuditError);
  });

  it("raises a structured error when an explicit file cannot be read", () => {
    const dir = tempDir();
    const file = join(dir, "unreadable.jsonl");
    writeFileSync(file, "{}", "utf8");
    try {
      auditLocalLogs({ path: file });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(LogAuditError);
      expect((err as InstanceType<typeof LogAuditError>).code).toBe("AUDIT_PATH_UNREADABLE");
    }
  });

  it("counts unreadable files and malformed lines found while scanning a directory", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "unreadable-1.jsonl"), "{}", "utf8");
    writeFileSync(
      join(dir, "ok.jsonl"),
      [claudeLine({ ts: "2026-12-17T10:00:00Z", id: "m1", requestId: "r1", input: 1_000, read: 0, write: 0 }), '{"usage": broken'].join(
        "\n"
      ),
      "utf8"
    );
    const report = auditLocalLogs({ path: dir });
    expect(report.schemaVersion).toBe(4);
    expect(report.scan.filesFound).toBe(2);
    expect(report.scan.filesRead).toBe(1);
    expect(report.scan.filesSkipped).toBe(1);
    expect(report.scan.skippedFiles).toEqual([{ path: join(dir, "nested", "unreadable-1.jsonl"), code: "EACCES" }]);
    expect(report.scan.malformedLines).toBe(1);
    expect(report.sources.map((s) => s.source)).toEqual(["claude"]);
  });

  it("reports an empty explicit directory as zero sources, not as an empty Claude report", () => {
    const report = auditLocalLogs({ path: tempDir() });
    expect(report.sources).toEqual([]);
    expect(report.scan.filesFound).toBe(0);
  });

  it("exits non-zero with a machine-readable error from the built CLI", () => {
    const cliPath = resolve(process.cwd(), "dist", "cli.js");
    const missing = join(tempDir(), "nope");
    const res = spawnSync(process.execPath, [cliPath, "audit-logs", "--path", missing, "--json"], { encoding: "utf8" });
    expect(res.status).toBe(1);
    const body = JSON.parse(res.stdout) as { schemaVersion: number; error: { code: string; path: string; message: string } };
    expect(body.schemaVersion).toBe(4);
    expect(body.error.code).toBe("AUDIT_PATH_NOT_FOUND");
    expect(body.error.path).toBe(missing);

    const human = spawnSync(process.execPath, [cliPath, "audit-logs", "--path", missing], { encoding: "utf8" });
    expect(human.status).toBe(1);
    expect(human.stderr).toContain("AUDIT_PATH_NOT_FOUND");
  });
});
