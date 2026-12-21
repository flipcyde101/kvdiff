import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWindowsBinary } from "../src/launcher/spawn.js";

/**
 * Astra round 10 (other area): a name with a runnable extension that names an existing file is that
 * file, even when PATHEXT does not list its extension. `run.exe` with PATHEXT=CMD used to try
 * `run.exe.CMD` first and start that file instead of the one the command named.
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function dirWith(...names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "kv-r10-win-"));
  dirs.push(dir);
  for (const n of names) writeFileSync(join(dir, n), "x");
  return dir;
}

describe("an explicitly named runnable file comes first", () => {
  it("path-qualified and bare, with PATHEXT not listing .exe", () => {
    const dir = dirWith("run.exe", "run.exe.CMD");
    expect(resolveWindowsBinary(join(dir, "run.exe"), { PATHEXT: "CMD" })).toBe(join(dir, "run.exe"));
    expect(resolveWindowsBinary("run.exe", { PATHEXT: "CMD", PATH: dir })).toBe(join(dir, "run.exe"));
  });

  it("control: a runnable name that is not there still finds its suffixed file", () => {
    const dir = dirWith("run.exe.CMD");
    expect(resolveWindowsBinary(join(dir, "run.exe"), { PATHEXT: "CMD" })).toBe(join(dir, "run.exe.CMD"));
  });

  it("control: an extensionless or unrecognized dotted name still tries PATHEXT first", () => {
    const dir = dirWith("claude", "claude.CMD", "my.agent", "my.agent.CMD");
    expect(resolveWindowsBinary(join(dir, "claude"), { PATHEXT: ".CMD" })).toBe(join(dir, "claude.CMD"));
    expect(resolveWindowsBinary(join(dir, "my.agent"), { PATHEXT: ".CMD" })).toBe(join(dir, "my.agent.CMD"));
  });
});
