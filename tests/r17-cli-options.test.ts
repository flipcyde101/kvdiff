import { afterEach, describe, expect, it, vi } from "vitest";
import { main, parseArgs, parseDurationMs } from "../src/cli.js";

/*
 * Neon R17: audit-logs options were ignored on every other command and --path silently overrode
 * --claude-dir and --codex-dir; `--format json` did not get the JSON invalid-arguments error that
 * --json gets; and an --older-than beyond the Date range crashed prune after it had changed the
 * database.
 */

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("R17.1: audit-logs options belong to audit-logs", () => {
  it.each([
    [["serve", "--path", "/tmp/logs"], /--path applies only to "kvdiff audit-logs"/],
    [["sessions", "--min-prompt", "5000"], /--min-prompt applies only to "kvdiff audit-logs"/],
    [["report", "--claude-dir", "/x", "--codex-dir", "/y"], /--claude-dir, --codex-dir apply only to "kvdiff audit-logs"/],
    [["--path", "/tmp/a", "--", "claude"], /--path applies only to "kvdiff audit-logs"/],
  ])("refuses %j", (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it("refuses --path with --claude-dir or --codex-dir", () => {
    expect(() => parseArgs(["audit-logs", "--path", "/tmp/a", "--claude-dir", "/nonexistent"])).toThrow(/--path .*--claude-dir/);
    expect(() => parseArgs(["audit-logs", "--path", "/tmp/a", "--codex-dir", "/n"])).toThrow(/--path .*--codex-dir/);
  });

  it("controls: audit-logs takes them", () => {
    expect(parseArgs(["audit-logs", "--path", "/tmp/a", "--min-prompt", "5000"]).auditPath).toBe("/tmp/a");
    expect(parseArgs(["audit-logs", "--claude-dir", "/c", "--codex-dir", "/d"]).codexDir).toBe("/d");
  });
});

describe("R17.2: --format json gets the JSON error", () => {
  it.each([
    [["report", "--format", "json", "--out", "foo.json"]],
    [["report", "--out", "foo.json", "--format", "json"]],
  ])("%j", async (argv) => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void out.push(line));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await main(argv);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out.join("\n"))).toMatchObject({ schemaVersion: 1, error: "invalid_arguments" });
    expect(err).not.toHaveBeenCalled();
  });

  it("control: --format md keeps the text error", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await main(["report", "--format", "md", "--dry-run"]);
    expect(err.mock.calls[0]?.[0]).toMatch(/Invalid arguments/);
  });
});

describe("R17.3: --older-than stays inside the Date range", () => {
  it("refuses a duration beyond 100 years before prune runs", () => {
    expect(() => parseDurationMs("99999999999d")).toThrow(/at most 36500d/);
    expect(() => parseArgs(["prune", "--older-than", "99999999999d"])).toThrow(/at most 36500d/);
    expect(() => parseDurationMs(`${"9".repeat(400)}ms`)).toThrow(/at most 36500d/);
  });

  it("controls", () => {
    expect(parseDurationMs("36500d")).toBe(36500 * 86_400_000);
    expect(parseDurationMs("14d")).toBe(14 * 86_400_000);
  });
});
