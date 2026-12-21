import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWrappedCommand } from "../src/launcher/spawn.js";

/**
 * N01: `kvdiff -- <agent> <args>` on Windows. Agents installed with npm are `.cmd` shims, and a
 * batch file's arguments pass through cmd.exe, which expands %VAR%, splits on its own
 * metacharacters and stops at a line break. An argument is often text the user did not write (a
 * prompt taken from an issue or a file), so it must reach the program byte for byte: never
 * expanded with the environment's secrets, never run as a command.
 */
const WIN = process.platform === "win32";
const SECRET = "sk-kvdiff-n01-secret-0123456789";

/** The text npm (cmd-shim 4+, npm 7+) writes for a node script; compare node_modules/.bin/*.cmd. */
function npmShim(relativeScript: string): string {
  return [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    "",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    "",
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${relativeScript}" %*`,
    "",
  ].join("\r\n");
}

describe.runIf(WIN)("N01: arguments reach the program behind a Windows batch file unchanged", () => {
  let dir: string;
  let out: string;
  let pwned: string;
  let plainCmd: string;
  let oddPathCmd: string;
  let shimCmd: string;
  let foreignShimCmd: string;

  beforeAll(() => {
    // A space in the path on purpose: the batch file's own path must be quoted too.
    dir = mkdtempSync(join(tmpdir(), "kvdiff n01 "));
    out = join(dir, "args.json");
    pwned = join(dir, "pwned.txt");
    const dump = join(dir, "dump.cjs");
    writeFileSync(dump, 'require("node:fs").writeFileSync(process.env.KV_ARGS_OUT, JSON.stringify(process.argv.slice(2)));\n');

    // A hand-written wrapper: not an npm shim, so it can only be started through cmd.exe.
    const batch = `@echo off\r\n"${process.execPath}" "${dump}" %*\r\n`;
    plainCmd = join(dir, "plain.cmd");
    writeFileSync(plainCmd, batch);
    const oddDir = join(dir, "odd %KVDIFF_TEST_SECRET% & dir");
    mkdirSync(oddDir);
    oddPathCmd = join(oddDir, "wrapper.bat");
    writeFileSync(oddPathCmd, batch);

    // npm's layout: node_modules/.bin/<name>.cmd starting ../<pkg>/cli.js with node.
    const bin = join(dir, "node_modules", ".bin");
    mkdirSync(join(dir, "node_modules", "agent"), { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(dir, "node_modules", "agent", "cli.js"), readFileSync(dump));
    shimCmd = join(bin, "agent.cmd");
    writeFileSync(shimCmd, npmShim("..\\agent\\cli.js"));
    // The same shape with one more command in it: not npm's text, so it is not taken apart.
    foreignShimCmd = join(bin, "foreign.cmd");
    writeFileSync(foreignShimCmd, npmShim("..\\agent\\cli.js").replace("SETLOCAL\r\n", "SETLOCAL\r\nSET KVDIFF_N01_FOREIGN=1\r\n"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    rmSync(out, { force: true });
    rmSync(pwned, { force: true });
  });

  function run(cmd: string, args: string[]): Promise<number> {
    return runWrappedCommand({
      command: [cmd, ...args],
      proxyUrl: "http://127.0.0.1:1",
      sessionId: "s-n01",
      env: { ...process.env, KV_ARGS_OUT: out, KVDIFF_TEST_SECRET: SECRET },
    });
  }

  async function argsSeenBy(cmd: string, args: string[]): Promise<string[]> {
    expect(await run(cmd, args)).toBe(0);
    return JSON.parse(readFileSync(out, "utf8")) as string[];
  }

  /** Every way an argument has been seen to change, break out of its quotes or run. */
  const hostile = (): string[] => [
    "%KVDIFF_TEST_SECRET%",
    "before %KVDIFF_TEST_SECRET% after",
    "%PATH%",
    "100%",
    "%",
    "%%",
    "%~dp0 %1 %*",
    "!KVDIFF_TEST_SECRET!",
    'say "hi" twice',
    'a"b',
    'a\\"b',
    'a\\\\"b c',
    "C:\\dir\\",
    "C:\\dir with space\\",
    "the argument after a trailing backslash",
    "x&y",
    "a|b",
    "a<b>c",
    "a^b",
    "^",
    "(paren)",
    "a,b;c=d",
    "",
    "tab\there",
    "'single'",
    "plain",
    "--flag=value",
    "caf\u00e9 \u2713",
    `" & echo pwned> "${pwned}" & "`,
    `"&echo pwned>"${pwned}"&"`,
    `\\" & echo pwned> "${pwned}`,
    `x" | echo pwned> "${pwned}`,
  ];

  it("does not expand %VAR% in an argument: a secret in the environment stays out of the command line", async () => {
    const seen = await argsSeenBy(plainCmd, ["%KVDIFF_TEST_SECRET%", "key=%KVDIFF_TEST_SECRET%", "!KVDIFF_TEST_SECRET!"]);
    expect(JSON.stringify(seen)).not.toContain(SECRET);
    expect(seen).toEqual(["%KVDIFF_TEST_SECRET%", "key=%KVDIFF_TEST_SECRET%", "!KVDIFF_TEST_SECRET!"]);
  });

  it("passes quotes, backslashes and cmd metacharacters to a batch file's program unchanged, and runs none of them", async () => {
    const args = hostile();
    expect(await argsSeenBy(plainCmd, args)).toEqual(args);
    expect(existsSync(pwned)).toBe(false);
  });

  it("runs a batch file whose own path has spaces, % and &", async () => {
    const args = ["one", "two words", "%KVDIFF_TEST_SECRET%"];
    expect(await argsSeenBy(oddPathCmd, args)).toEqual(args);
  });

  it.each([
    ["a line feed", "first line\nsecond line"],
    ["a carriage return", "first\rsecond"],
    ["a command after a line break", `x\r\necho pwned> "${"PWNED"}"`],
  ])("refuses %s in a batch file argument before starting anything", async (_name, arg) => {
    await expect(run(plainCmd, ["ok", arg.replace("PWNED", pwned)])).rejects.toThrow(/line break/i);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(pwned)).toBe(false);
  });

  it("starts an npm shim's node script directly, so every argument arrives unchanged, line breaks included", async () => {
    const args = [...hostile(), "first line\nsecond line", "crlf\r\nline", `x\r\necho pwned> "${pwned}"`];
    expect(await argsSeenBy(shimCmd, args)).toEqual(args);
    expect(existsSync(pwned)).toBe(false);
  });

  it("finds an npm shim by name on PATH, as an agent is started", async () => {
    const args = ["-p", "fix %KVDIFF_TEST_SECRET%\nthen stop"];
    expect(await runWrappedCommand({
      command: ["agent", ...args],
      proxyUrl: "http://127.0.0.1:1",
      sessionId: "s-n01",
      env: { ...process.env, PATH: `${join(dir, "node_modules", ".bin")};${process.env.PATH ?? ""}`, Path: undefined, KV_ARGS_OUT: out, KVDIFF_TEST_SECRET: SECRET },
    })).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(args);
  });

  it("treats a batch file that is not exactly npm's shim as a batch file", async () => {
    const args = hostile();
    expect(await argsSeenBy(foreignShimCmd, args)).toEqual(args);
    await expect(run(foreignShimCmd, ["a\nb"])).rejects.toThrow(/line break/i);
  });

  it("returns the batch file's exit code", async () => {
    const failing = join(dir, "fail.cmd");
    writeFileSync(failing, "@echo off\r\nexit /b 7\r\n");
    expect(await run(failing, ["%KVDIFF_TEST_SECRET%"])).toBe(7);
  });

  it("runs a batch file with Windows' own cmd.exe, whatever ComSpec names", async () => {
    // The quoting is cmd.exe's. ComSpec can name another command processor (a replacement shell
    // sets it for everything started from it), and that one reads the same line differently.
    const args = hostile();
    const env: NodeJS.ProcessEnv = { ...process.env, KV_ARGS_OUT: out, KVDIFF_TEST_SECRET: SECRET };
    for (const key of Object.keys(env)) if (key.toLowerCase() === "comspec") delete env[key];
    env.ComSpec = process.execPath;
    expect(await runWrappedCommand({ command: [plainCmd, ...args], proxyUrl: "http://127.0.0.1:1", sessionId: "s-n01", env })).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(args);
    expect(existsSync(pwned)).toBe(false);
  });
});
