import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { npmShimTarget } from "../src/launcher/spawn.js";

/*
 * Neon round 6 V11 (U06 residual): the node.exe for an npm shim came from resolveWindowsBinary(),
 * which stops at the first PATH hit. A relative entry ("." with a planted node.exe), or a
 * `node.exe.COM` under a PATHEXT listing .COM, made the shim throw although a real node.exe sat in
 * a later absolute PATH directory; and a drive-rooted entry such as `\` passed isAbsolute() though
 * it names the root of whatever drive the current directory is on. Only fully qualified PATH
 * directories (drive letter plus separator, or a UNC share) are searched now, for node.exe itself.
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
  const root = mkdtempSync(join(tmpdir(), "kvdiff-v11-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const shimDir = join(root, "tools");
  const repo = join(root, "repo");
  const early = join(root, "early");
  const nodeDir = join(root, "nodejs");
  for (const d of [shimDir, repo, early, nodeDir]) mkdirSync(d);
  writeFileSync(join(shimDir, "claude.cmd"), SHIM);
  writeFileSync(join(shimDir, "cli.js"), "");
  writeFileSync(join(repo, "node.exe"), "planted");
  const cwd = process.cwd();
  process.chdir(repo);
  cleanups.push(() => process.chdir(cwd));
  return { shim: join(shimDir, "claude.cmd"), repo, early, nodeDir };
}

describe.runIf(process.platform === "win32")("V11: the shim's node.exe comes from a fully qualified PATH directory", () => {
  it("a relative entry with a planted node.exe does not hide a later real one", () => {
    const { shim, nodeDir } = layout();
    writeFileSync(join(nodeDir, "node.exe"), "");
    expect(npmShimTarget(shim, { PATH: `.;${nodeDir}`, PATHEXT: ".EXE;.CMD" })?.node).toBe(join(nodeDir, "node.exe"));
  });

  it("a node.exe.COM earlier on PATH does not hide a later node.exe", () => {
    const { shim, early, nodeDir } = layout();
    writeFileSync(join(early, "node.exe.COM"), "");
    writeFileSync(join(nodeDir, "node.exe"), "");
    expect(npmShimTarget(shim, { PATH: `${early};${nodeDir}`, PATHEXT: ".COM;.BAT" })?.node).toBe(join(nodeDir, "node.exe"));
  });

  it("a drive-rooted entry (\\) is never searched: it is the current drive's root", () => {
    const { shim, repo } = layout();
    // `\<dirs under the drive root>` reaches the planted node.exe only through the current drive.
    const rooted = repo.slice(parse(repo).root.length - 1);
    expect(rooted.startsWith("\\")).toBe(true);
    expect(() => npmShimTarget(shim, { PATH: rooted, PATHEXT: ".EXE;.CMD" })).toThrow(/no node\.exe beside it/);
  });

  it("control: quoted absolute entries and a node.exe beside the shim still work", () => {
    const { shim, nodeDir } = layout();
    writeFileSync(join(nodeDir, "node.exe"), "");
    expect(npmShimTarget(shim, { PATH: `"${nodeDir}"`, PATHEXT: ".EXE" })?.node).toBe(join(nodeDir, "node.exe"));
    expect(() => npmShimTarget(shim, { PATH: ".", PATHEXT: ".EXE;.CMD" })).toThrow(/current directory/);
  });
});
