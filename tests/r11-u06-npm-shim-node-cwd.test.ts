import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { npmShimTarget } from "../src/launcher/spawn.js";

/**
 * Neon U06: the node.exe that starts an npm shim's script is the one beside the shim, else one found
 * on PATH. With neither, resolveWindowsBinary() returns the bare name "node.exe", which isFile()
 * resolved against the current directory: a node.exe in an untrusted working tree (a cloned
 * repository) was run. The current directory is never searched. With no node found the shim is not
 * handed to cmd.exe either, whose lookup of `node` starts in the current directory: it is refused.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const SHIM = [
  "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\cli.js" %*', "",
].join("\r\n");

function layout() {
  const root = mkdtempSync(join(tmpdir(), "kvdiff-u06-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const shimDir = join(root, "tools");
  const repo = join(root, "repo");
  const pathDir = join(root, "nodejs");
  for (const d of [shimDir, repo, pathDir]) mkdirSync(d);
  writeFileSync(join(shimDir, "claude.cmd"), SHIM);
  writeFileSync(join(shimDir, "cli.js"), "");
  writeFileSync(join(repo, "node.exe"), "planted");
  const cwd = process.cwd();
  process.chdir(repo);
  cleanups.push(() => process.chdir(cwd));
  return { shim: join(shimDir, "claude.cmd"), shimDir, pathDir };
}

describe("U06: an npm shim never starts a node.exe from the current directory", () => {
  it("no node beside the shim or on PATH: refused, with a message", () => {
    const { shim } = layout();
    expect(() => npmShimTarget(shim, { PATH: "", PATHEXT: ".EXE;.CMD" })).toThrow(/no node\.exe beside it/);
  });

  it("a relative PATH entry is the current directory too", () => {
    const { shim } = layout();
    expect(() => npmShimTarget(shim, { PATH: ".", PATHEXT: ".EXE;.CMD" })).toThrow(/current directory/);
  });

  // The shim path runs only on Windows, and the PATH lookup accepts only Windows-qualified directories.
  it.runIf(process.platform === "win32")("control: node.exe beside the shim, or in an absolute PATH directory, is used", () => {
    const { shim, shimDir, pathDir } = layout();
    writeFileSync(join(pathDir, "node.exe"), "");
    expect(npmShimTarget(shim, { PATH: pathDir, PATHEXT: ".EXE;.CMD" })?.node).toBe(join(pathDir, "node.exe"));
    writeFileSync(join(shimDir, "node.exe"), "");
    expect(npmShimTarget(shim, { PATH: pathDir, PATHEXT: ".EXE;.CMD" })?.node).toBe(join(shimDir, "node.exe"));
  });
});
