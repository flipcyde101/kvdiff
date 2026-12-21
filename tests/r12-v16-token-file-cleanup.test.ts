import { afterEach, describe, expect, it, vi } from "vitest";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { writeAccessTokenFile } from "../src/proxy/auth.js";

/*
 * Neon round 6 V16: (1) wrap mode removed its token files only when publishing both had succeeded, so
 * a failure writing `ui-token` after `ui-token-<port>` left the per-port file (a live credential) on
 * disk; serve, ui and demo withdraw unconditionally. (2) On POSIX the token was written in place: an
 * existing world-readable file held the new token until chmod ran, and a symlink at the path was
 * followed. The file is now written fresh (0600) and renamed over the path.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  process.exitCode = undefined;
  vi.restoreAllMocks();
});
const home = () => {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-v16-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

describe("V16 1: wrap mode withdraws a token file it wrote when the next one fails", () => {
  it("ui-token cannot be written (a folder is in the way)", async () => {
    const dir = home();
    mkdirSync(join(dir, "ui-token"));
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await main(["--db", join(dir, "k.db"), "--", process.execPath, "-e", ""], { ...process.env, KVDIFF_HOME: dir }, { isInteractive: () => false }).catch(() => undefined);
    expect(readdirSync(dir).filter((f) => /^ui-token-/.test(f))).toEqual([]);
  });
});

describe.runIf(process.platform !== "win32")("V16 2: the token file is replaced, not written in place", () => {
  it("an existing world-readable file is replaced by a 0600 one", () => {
    const dir = home();
    const path = join(dir, "ui-token");
    writeFileSync(path, "old\n", { mode: 0o644 });
    writeAccessTokenFile(path, "new");
    expect(readFileSync(path, "utf8")).toBe("new\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("a symlink at the path is replaced, its target untouched", () => {
    const dir = home();
    const target = join(dir, "elsewhere");
    writeFileSync(target, "keep\n");
    symlinkSync(target, join(dir, "ui-token"));
    writeAccessTokenFile(join(dir, "ui-token"), "new");
    expect(readFileSync(target, "utf8")).toBe("keep\n");
    expect(lstatSync(join(dir, "ui-token")).isSymbolicLink()).toBe(false);
  });
});

describe("V16 control: a token file is written and readable", () => {
  it("new file", () => {
    const dir = home();
    writeAccessTokenFile(join(dir, "sub", "ui-token"), "tok");
    expect(readFileSync(join(dir, "sub", "ui-token"), "utf8")).toBe("tok\n");
    expect(readdirSync(join(dir, "sub"))).toEqual(["ui-token"]);
  });
});
