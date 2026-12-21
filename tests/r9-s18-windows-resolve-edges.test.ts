import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWindowsBinary } from "../src/launcher/spawn.js";

/*
 * Neon round 3 S18: three edges of resolveWindowsBinary.
 * 1. A drive-relative name (`C:claude`) has no slash, so it was joined to each PATH directory
 *    (an invalid path) instead of being looked up where it points.
 * 2. A PATHEXT of only spaces or semicolons is not empty, so the default was skipped and no
 *    extension was tried at all. Entries are now normalized, with the default when none is left.
 * 3. An explicit `claude.cmd` under a PATHEXT without `.CMD` was looked up as `claude.cmd.COM`,
 *    `claude.cmd.EXE`, ... and never as written, so its npm shim was missed.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kv-s18-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function touch(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, "x");
  return p;
}
const PATHEXT = ".COM;.EXE;.BAT;.CMD";

describe("S18.1: a drive-relative name is path-qualified", () => {
  it.runIf(process.platform === "win32")("C:name is found where it points, with a PATHEXT extension added", () => {
    // A file in the current directory, named relative to the current drive (`F:name`).
    const name = `kv-s18-${randomBytes(4).toString("hex")}`;
    const file = touch(process.cwd(), `${name}.CMD`);
    cleanups.push(() => rmSync(file, { force: true }));
    const drive = process.cwd().slice(0, 2);
    expect(resolveWindowsBinary(`${drive}${name}`, { PATH: tempDir(), PATHEXT })).toBe(`${drive}${name}.CMD`);
  });

  it("control: a drive-relative name that is not there is returned unchanged, never joined to PATH", () => {
    expect(resolveWindowsBinary("C:no-such-agent", { PATH: tempDir(), PATHEXT })).toBe("C:no-such-agent");
  });
});

describe("S18.2: a PATHEXT with no extension in it falls back to the default", () => {
  it.each([" ", ";;", " ; ; "])("PATHEXT %j still finds the .CMD", (pathext) => {
    const dir = tempDir();
    const cmd = touch(dir, "codex.CMD");
    expect(resolveWindowsBinary("codex", { PATH: dir, PATHEXT: pathext })).toBe(cmd);
  });

  it("an entry without its dot still counts", () => {
    const dir = tempDir();
    const cmd = touch(dir, "codex.CMD");
    expect(resolveWindowsBinary("codex", { PATH: dir, PATHEXT: "EXE;CMD" })).toBe(cmd);
  });

  it("control: a real PATHEXT is still honored (only .CMD here)", () => {
    const dir = tempDir();
    touch(dir, "gemini.EXE");
    const cmd = touch(dir, "gemini.CMD");
    expect(resolveWindowsBinary("gemini", { PATH: dir, PATHEXT: ".CMD" })).toBe(cmd);
  });
});

describe("S18.3: an explicit runnable extension is used as written", () => {
  it("claude.cmd under a PATHEXT without .CMD is found in PATH", () => {
    const dir = tempDir();
    const cmd = touch(dir, "claude.cmd");
    expect(resolveWindowsBinary("claude.cmd", { PATH: dir, PATHEXT: ".COM;.EXE" })).toBe(cmd);
  });

  it("control: a path-qualified run.bat under a PATHEXT without .BAT is used as given", () => {
    const dir = tempDir();
    const bat = touch(dir, "run.bat");
    expect(resolveWindowsBinary(bat, { PATHEXT: ".EXE" })).toBe(bat);
  });

  it("control: a dotted name whose extension is not runnable still tries PATHEXT", () => {
    const dir = tempDir();
    const cmd = touch(dir, "my.agent.CMD");
    expect(resolveWindowsBinary("my.agent", { PATH: dir, PATHEXT })).toBe(cmd);
  });
});
