import { describe, expect, it, vi } from "vitest";

/*
 * Neon R09: with --force, a report takes the permission bits of the file it replaces. statSync
 * followed a symlink at the target, so the new regular file took the link target's bits (0644,
 * world-readable, for a report with raw excerpts), and the 0o7777 mask kept setuid, setgid and
 * sticky bits. lstatSync now reads the target itself and only the 0o777 bits are kept.
 */

const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const entries: Record<string, { lstat: number; stat: number }> = {
  "/r/link.html": { lstat: S_IFLNK | 0o777, stat: S_IFREG | 0o644 },
  "/r/suid.html": { lstat: S_IFREG | 0o4755, stat: S_IFREG | 0o4755 },
  "/r/plain.html": { lstat: S_IFREG | 0o640, stat: S_IFREG | 0o640 },
};
const fakeStat = (mode: number) => ({ mode, isFile: () => (mode & 0o170000) === S_IFREG, isSymbolicLink: () => (mode & 0o170000) === S_IFLNK });

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const pick = (which: "lstat" | "stat", orig: (...a: never[]) => unknown) =>
    ((path: string, ...rest: never[]) => {
      const e = entries[String(path).replace(/\\/g, "/")];
      return e ? fakeStat(e[which]) : orig(path as never, ...rest);
    }) as never;
  return { ...real, default: real, lstatSync: pick("lstat", real.lstatSync as never), statSync: pick("stat", real.statSync as never) };
});

const { reportMode } = await import("../src/report/export.js");

describe("R09: the mode a forced report takes", () => {
  it("a symlink at the target gives the new file 0600, not the link target's bits", () => {
    expect(reportMode("/r/link.html", true)).toBe(0o600);
  });

  it("setuid, setgid and sticky bits are dropped", () => {
    expect(reportMode("/r/suid.html", true)).toBe(0o755);
  });

  it("controls: a regular file keeps its bits, and without --force the mode is 0600", () => {
    expect(reportMode("/r/plain.html", true)).toBe(0o640);
    expect(reportMode("/r/plain.html", false)).toBe(0o600);
    expect(reportMode("/r/missing.html", true)).toBe(0o600);
  });
});
