import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWindowsBinary } from "../src/launcher/spawn.js";

/*
 * Neon R04: how wrap mode finds the program to start on Windows.
 * - npm installs an extensionless `#!/bin/sh` script beside each `.cmd` shim. A path-qualified
 *   command (`./node_modules/.bin/claude`) found that script first and Windows could not start it
 *   (EFTYPE); like cmd.exe, a name without a PATHEXT extension now tries the PATHEXT extensions
 *   first.
 * - Windows environment names are case-insensitive: `path` and `pathext` (Git Bash, MSYS2) count.
 * - A PATH entry may be quoted (`"C:\Program Files\nodejs"`).
 * - A dotted bare name (`my.agent`) whose dot is not a PATHEXT extension still tries them.
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kv-r04-"));
  dirs.push(dir);
  return dir;
}

function touch(dir: string, name: string, text = "x"): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
}

// File names carry the PATHEXT spelling, so the lookups agree on case-sensitive file systems too.
const PATHEXT = ".COM;.EXE;.BAT;.CMD";

describe("R04: resolveWindowsBinary", () => {
  it("a path-qualified npm command starts its .cmd shim, not the sh script beside it", () => {
    const bin = join(tempDir(), "node_modules", ".bin");
    touch(bin, "claude", "#!/bin/sh\nexec node cli.js \"$@\"\n");
    const cmd = touch(bin, "claude.CMD");
    expect(resolveWindowsBinary(join(bin, "claude"), { PATHEXT })).toBe(cmd);
    expect(resolveWindowsBinary(`${bin}/claude`, { PATHEXT })).toBe(`${bin}/claude.CMD`);
  });

  it("a path-qualified name with a PATHEXT extension is used as given", () => {
    const dir = tempDir();
    const exe = touch(dir, "agent.exe");
    touch(dir, "agent.exe.cmd");
    expect(resolveWindowsBinary(exe, { PATHEXT })).toBe(exe);
    // The extension is matched without regard to case.
    expect(resolveWindowsBinary(join(dir, "agent.EXE"), { PATHEXT }).toLowerCase()).toBe(exe.toLowerCase());
  });

  it("control: a path-qualified file with no PATHEXT match is still returned", () => {
    const dir = tempDir();
    const plain = touch(dir, "tool");
    expect(resolveWindowsBinary(plain, { PATHEXT })).toBe(plain);
  });

  it("reads PATH and PATHEXT whatever the case of their names", () => {
    const dir = tempDir();
    const cmd = touch(dir, "codex.CMD");
    expect(resolveWindowsBinary("codex", { path: dir, pathext: PATHEXT })).toBe(cmd);
    expect(resolveWindowsBinary("codex", { Path: dir })).toBe(cmd);
    // Only `.CMD` is executable here, so the `.exe` is passed over.
    const only = tempDir();
    touch(only, "gemini.EXE");
    const geminiCmd = touch(only, "gemini.CMD");
    expect(resolveWindowsBinary("gemini", { PATH: only, PathExt: ".CMD" })).toBe(geminiCmd);
  });

  it("strips the quotes around a PATH entry", () => {
    const dir = join(tempDir(), "Program Files", "nodejs");
    const exe = touch(dir, "node.EXE");
    expect(resolveWindowsBinary("node", { PATH: `"${dir}";C:\\nowhere`, PATHEXT })).toBe(exe);
  });

  it("tries the PATHEXT extensions for a dotted bare name", () => {
    const dir = tempDir();
    const cmd = touch(dir, "my.agent.CMD");
    expect(resolveWindowsBinary("my.agent", { PATH: dir, PATHEXT })).toBe(cmd);
    // A bare name with a PATHEXT extension is looked up as written.
    const exe = touch(dir, "run.exe");
    expect(resolveWindowsBinary("run.exe", { PATH: dir, PATHEXT })).toBe(exe);
  });

  it("control: an unknown name is returned unchanged", () => {
    expect(resolveWindowsBinary("no-such-agent", { PATH: tempDir(), PATHEXT })).toBe("no-such-agent");
  });
});
