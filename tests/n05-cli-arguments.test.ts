import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { main, parseArgs } from "../src/cli.js";
import type { TurnRecord } from "../src/types.js";

/**
 * N05: an argument kvdiff does not use is an error, never ignored. Ignoring one exported the wrong
 * session (`report --format html --include-excerpts <id>` took the latest session), let a CI gate
 * pass without running anything (`kvdiff --fail-on-break ./run.sh` printed the help and exited 0)
 * and dropped a wrapped command (`kvdiff serve -- claude`).
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  process.exitCode = undefined;
  await main(argv, {}, {});
  const exitCode = Number(process.exitCode ?? 0);
  vi.restoreAllMocks();
  process.exitCode = undefined;
  return { stdout: out.join("\n"), stderr: err.join("\n"), exitCode };
}

describe("N05: the session id of `report` is found wherever it stands", () => {
  it("takes the id after the options, as it does right after `report`", () => {
    expect(parseArgs(["report", "--format", "html", "--include-excerpts", "run-1a2b3c4d"])).toMatchObject({
      mode: "report",
      sessionId: "run-1a2b3c4d",
      reportFormat: "html",
      includeExcerpts: true,
    });
    expect(parseArgs(["report", "run-1a2b3c4d", "--json"])).toMatchObject({ mode: "report", sessionId: "run-1a2b3c4d", json: true });
    expect(parseArgs(["--db", "x.db", "report", "--json", "run-1a2b3c4d"])).toMatchObject({ mode: "report", sessionId: "run-1a2b3c4d", dbPath: "x.db" });
    expect(parseArgs(["report"]).sessionId).toBeUndefined();
    // A session may be named like a command: after `report` the word is an id.
    expect(parseArgs(["report", "serve"])).toMatchObject({ mode: "report", sessionId: "serve" });
  });

  it("refuses a second id instead of picking one", () => {
    expect(() => parseArgs(["report", "run-aaaaaaaa", "run-bbbbbbbb"])).toThrow(/one session/i);
    expect(() => parseArgs(["report", "run-aaaaaaaa", "--json", "run-bbbbbbbb"])).toThrow(/one session/i);
  });

  it("exports the session that was named, not the latest one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-n05-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "kvdiff.db");
    const store = new KvStore(dbPath);
    const turn = (sessionId: string, timestampMs: number): Omit<TurnRecord, "id"> => ({
      sessionId,
      turnIndex: 1,
      timestampMs,
      provider: "anthropic",
      endpoint: "/v1/messages",
      model: "claude-sonnet-5-5",
      statusCode: 200,
      latencyMs: 10,
      healed: false,
      healChanges: [],
      usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 100 },
      costUsd: null,
      diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "first", wastedUsd: 0, cacheHitRate: 0 },
      rawRequestBody: "{}",
    });
    try {
      store.createSession({ id: "run-0lder000", label: "older", healed: false });
      store.recordTurn(turn("run-0lder000", Date.UTC(2026, 11, 1)));
      store.createSession({ id: "run-newer000", label: "newer", healed: false });
      store.recordTurn(turn("run-newer000", Date.UTC(2026, 11, 18)));
    } finally {
      store.close();
    }
    const out = join(dir, "report.html");
    const res = await runCli(["report", "--format", "html", "--out", out, "--json", "--db", dbPath, "run-0lder000"]);
    expect(res.exitCode).toBe(0);
    expect((JSON.parse(res.stdout) as { sessionId: string }).sessionId).toBe("run-0lder000");
    const text = await runCli(["report", "--json", "--db", dbPath, "run-0lder000"]);
    expect((JSON.parse(text.stdout) as { session: { id: string } }).session.id).toBe("run-0lder000");
  });
});

describe("N05: words kvdiff does not use are refused", () => {
  it("a command given without `--` is an error that says where it goes", () => {
    expect(() => parseArgs(["--fail-on-break", "--min-hit-rate", "80", "./run-agent.sh"])).toThrow(/after "--"/);
    expect(() => parseArgs(["claude", "-p", "a prompt that must not be echoed"])).toThrow(/after "--"/);
    try {
      parseArgs(["claude", "a prompt that must not be echoed"]);
      expect.unreachable();
    } catch (err) {
      // Only the first word (the executable) is named: later words can be prompt text.
      expect((err as Error).message).toContain('"claude"');
      expect((err as Error).message).not.toContain("prompt that must not be echoed");
    }
  });

  it("a misspelled command is an error, not the help page", () => {
    expect(() => parseArgs(["session", "--json"])).toThrow(/unknown command.*"session"/i);
    expect(() => parseArgs(["sessions", "extra"])).toThrow(/unexpected argument.*"extra"/i);
    expect(() => parseArgs(["serve", "ui"])).toThrow(/unexpected argument.*"ui"/i);
    expect(() => parseArgs(["prune", "--older-than", "7d", "now"])).toThrow(/unexpected argument.*"now"/i);
  });

  it("`--` needs a command", () => {
    expect(() => parseArgs(["--fail-on-break", "--"])).toThrow(/command after "--"/i);
    expect(() => parseArgs(["--"])).toThrow(/command after "--"/i);
  });

  it("a command word and a wrapped command cannot be combined", () => {
    expect(() => parseArgs(["serve", "--", "claude"])).toThrow(/"serve".*"--"/);
    expect(() => parseArgs(["report", "run-1a2b3c4d", "--", "claude"])).toThrow(/"report".*"--"/);
    expect(() => parseArgs(["--demo", "--", "claude"])).toThrow(/"--demo".*"--"/);
    expect(() => parseArgs(["--demo", "serve"])).toThrow(/"--demo".*"serve"/);
  });

  it("options without anything to do are an error", () => {
    expect(() => parseArgs(["--port", "4318"])).toThrow(/no command/i);
    expect(() => parseArgs(["--heal", "--db", "x.db"])).toThrow(/no command/i);
  });

  it("CI gates apply to a wrapped command only", () => {
    expect(() => parseArgs(["--fail-on-break"])).toThrow(/no command given.*after "--"/i);
    expect(() => parseArgs(["serve", "--fail-on-break", "--min-hit-rate", "80"])).toThrow(/--fail-on-break, --min-hit-rate/);
    expect(() => parseArgs(["sessions", "--fail-on-compaction"])).toThrow(/--fail-on-compaction/);
    expect(parseArgs(["--fail-on-break", "--fail-on-compaction", "--min-hit-rate", "80", "--", "claude"])).toMatchObject({
      mode: "wrap",
      failOnBreak: true,
      failOnCompaction: true,
      minHitRate: 80,
    });
  });

  it("the last --format wins, including json", () => {
    const mdThenJson = parseArgs(["report", "--format", "md", "--format", "json"]);
    expect(mdThenJson.json).toBe(true);
    expect(mdThenJson.reportFormat).toBeUndefined();
    const jsonThenMd = parseArgs(["report", "--format", "json", "--format", "md"]);
    expect(jsonThenMd).toMatchObject({ reportFormat: "md", json: false });
    // --json itself is a separate switch: a share report's receipt as JSON.
    expect(parseArgs(["report", "--json", "--format", "md"])).toMatchObject({ reportFormat: "md", json: true });
    expect(() => parseArgs(["report", "--format", "md", "--format", "json", "--out", "x.md"])).toThrow(/--format md\|html/);
  });

  it("what worked before still does", () => {
    expect(parseArgs([]).mode).toBe("help");
    expect(parseArgs(["--help"]).mode).toBe("help");
    expect(parseArgs(["bogus", "--help"]).mode).toBe("help");
    expect(parseArgs(["report", "--help"]).mode).toBe("help");
    expect(parseArgs(["-v"]).mode).toBe("version");
    expect(parseArgs(["--", "claude", "serve", "--", "report"])).toMatchObject({ mode: "wrap", wrappedCommand: ["claude", "serve", "--", "report"] });
    expect(parseArgs(["--port", "0", "serve"])).toMatchObject({ mode: "serve", port: 0 });
    expect(parseArgs(["ui", "--db", "x.db"])).toMatchObject({ mode: "ui", dbPath: "x.db" });
    expect(parseArgs(["--db", "x.db", "sessions", "--json"])).toMatchObject({ mode: "sessions", json: true });
    expect(parseArgs(["prune", "--older-than", "7d"]).mode).toBe("prune");
    expect(parseArgs(["audit-logs", "--path", "logs"])).toMatchObject({ mode: "audit-logs", auditPath: "logs" });
    expect(parseArgs(["--demo", "--port", "0"])).toMatchObject({ mode: "demo", port: 0 });
  });
});

describe("N05: the CLI exits 1 on an argument it does not use", () => {
  it("a forgotten `--` neither prints the help nor exits 0", async () => {
    const res = await runCli(["--fail-on-break", "--min-hit-rate", "80", "./run-agent.sh"]);
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toMatch(/Invalid arguments: .*after "--"/);
  });

  it("an empty command after `--` exits 1", async () => {
    const res = await runCli(["--fail-on-break", "--"]);
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toBe("");
  });

  it("a misspelled command exits 1, as JSON under --json", async () => {
    const res = await runCli(["session", "--json"]);
    expect(res.exitCode).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ schemaVersion: 1, error: "invalid_arguments" });
    expect((JSON.parse(res.stdout) as { message: string }).message).toMatch(/unknown command/i);
  });

  it("`kvdiff serve -- claude` exits 1 instead of serving", async () => {
    const res = await runCli(["serve", "--port", "0", "--db", ":memory:", "--", "claude"]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/Invalid arguments/);
  });
});
