import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultShareExportIo, exportShareReport, type ShareExportIo } from "../src/report/export.js";
import type { SessionSummary, TurnSummary } from "../src/types.js";

/*
 * Round 4: report file publication.
 * B01: a forced replacement keeps the existing file's permission bits; a new file is 0600.
 * A10: without hard links, a new report is created exclusively (never overwriting) and a failed
 *      write removes only what this call created; --force renames over the target.
 * B06: the temporary name is short, so a destination near the name-length limit still works.
 * B07: only a temporary file this call created is ever removed; a name collision is retried.
 */

const session = { id: "s", label: "s", command: null, healed: false, createdAtMs: Date.UTC(2026, 11, 18), turnCount: 0 } as unknown as SessionSummary;
const report = { session, turns: [] as TurnSummary[] };
const opts = (outPath: string, force: boolean, io?: ShareExportIo) => ({ format: "md" as const, outPath, force, includeExcerpts: false, version: "9.9.9", io });

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r4-export-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const posix = process.platform !== "win32";

describe("B01: permissions of a replaced report", () => {
  it.skipIf(!posix)("--force keeps the existing file's mode, on success and on a failed write", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    for (const mode of [0o600, 0o640]) {
      writeFileSync(out, "previous");
      chmodSync(out, mode);
      exportShareReport(report, opts(out, true));
      expect(statSync(out).mode & 0o777).toBe(mode);
      expect(readFileSync(out, "utf8")).toContain("kvdiff cache report");
    }
    chmodSync(out, 0o600);
    const failing: ShareExportIo = {
      ...defaultShareExportIo,
      write: () => {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      },
    };
    expect(() => exportShareReport(report, opts(out, true, failing))).toThrow(/no space/);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["r.md"]);
  });

  it.skipIf(!posix)("a new report is created 0600", () => {
    const dir = tempDir();
    const out = join(dir, "new.md");
    exportShareReport(report, opts(out, false));
    expect(statSync(out).mode & 0o777).toBe(0o600);
  });
});

describe("A10: publication without hard links falls back safely", () => {
  const noLinks = (code: string): ShareExportIo => ({
    ...defaultShareExportIo,
    link: () => {
      throw Object.assign(new Error(`${code}: link not supported`), { code });
    },
  });

  for (const code of ["EPERM", "ENOTSUP", "EXDEV"]) {
    it(`${code} from link: a new report is created exclusively and no temp file is left`, () => {
      const dir = tempDir();
      const out = join(dir, "r.md");
      const res = exportShareReport(report, opts(out, false, noLinks(code)));
      expect(res.path).toBe(out);
      expect(readFileSync(out, "utf8")).toContain("kvdiff cache report");
      expect(readdirSync(dir)).toEqual(["r.md"]);
      if (posix) expect(statSync(out).mode & 0o777).toBe(0o600);
    });
  }

  it("the fallback never overwrites: an existing target is output_exists and stays as it was", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    writeFileSync(out, "previous");
    let err: unknown;
    try {
      exportShareReport(report, opts(out, false, noLinks("EPERM")));
    } catch (e) {
      err = e;
    }
    expect((err as { code?: string }).code).toBe("output_exists");
    expect(readFileSync(out, "utf8")).toBe("previous");
    expect(readdirSync(dir)).toEqual(["r.md"]);
  });

  // Round 6 (C03 / 6A09): the destination is never removed; the partial file is reported instead.
  it("a failed fallback write leaves the partial destination, says so, and a retry after removing it works", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    let writes = 0;
    const io: ShareExportIo = {
      ...noLinks("ENOTSUP"),
      // the temp file write succeeds; the destination write fails
      write: (fd, data) => {
        if (++writes === 2) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        defaultShareExportIo.write(fd, data);
      },
    };
    expect(() => exportShareReport(report, opts(out, false, io))).toThrow(/EIO.*partly written/);
    expect(readdirSync(dir)).toEqual(["r.md"]);
    rmSync(out);
    exportShareReport(report, opts(out, false, noLinks("ENOTSUP")));
    expect(readFileSync(out, "utf8")).toContain("kvdiff cache report");
  });

  // C08 (round 5): an ordinary error from the exclusive create is write_failed with its errno;
  // publish_unsupported is only for an unsupported create (tests/r5-export.test.ts).
  it("an ordinary exclusive-create failure in the fallback is write_failed with its errno", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    let creates = 0;
    const io: ShareExportIo = {
      ...noLinks("EPERM"),
      createExclusive: (path, mode) => {
        if (++creates === 2) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        return defaultShareExportIo.createExclusive(path, mode);
      },
    };
    let err: unknown;
    try {
      exportShareReport(report, opts(out, false, io));
    } catch (e) {
      err = e;
    }
    expect((err as { code?: string }).code).toBe("write_failed");
    expect((err as { details?: { errno?: string } }).details?.errno).toBe("EACCES");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("--force renames over the target and retries a transient EPERM (Windows)", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    writeFileSync(out, "previous");
    let calls = 0;
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      rename: (from, to) => {
        if (++calls === 1) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
        defaultShareExportIo.rename(from, to);
      },
    };
    exportShareReport(report, opts(out, true, io));
    expect(calls).toBe(2);
    expect(readFileSync(out, "utf8")).toContain("kvdiff cache report");
    expect(readdirSync(dir)).toEqual(["r.md"]);
  });
});

describe("B06: long destination names", () => {
  it("a 240-byte basename is written", () => {
    const dir = tempDir();
    const name = `${"r".repeat(237)}.md`;
    const res = exportShareReport(report, opts(join(dir, name), false));
    expect(res.path).toBe(join(dir, name));
    expect(readdirSync(dir)).toEqual([name]);
  });
});

describe("B07: temporary-file ownership", () => {
  it("a temp-name collision is retried and the colliding file is never removed", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    const names = [".kvdiff-collide.tmp", ".kvdiff-fresh.tmp"];
    writeFileSync(join(dir, names[0]), "someone else's file");
    const io: ShareExportIo = { ...defaultShareExportIo, tempName: () => names.shift() ?? ".kvdiff-x.tmp" };
    exportShareReport(report, opts(out, false, io));
    expect(readFileSync(join(dir, ".kvdiff-collide.tmp"), "utf8")).toBe("someone else's file");
    expect(readdirSync(dir).sort()).toEqual([".kvdiff-collide.tmp", "r.md"]);
  });

  it("when every temp name collides, the error is write_failed (not output_exists) and nothing is removed", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    writeFileSync(join(dir, ".kvdiff-same.tmp"), "not ours");
    const io: ShareExportIo = { ...defaultShareExportIo, tempName: () => ".kvdiff-same.tmp" };
    let err: unknown;
    try {
      exportShareReport(report, opts(out, false, io));
    } catch (e) {
      err = e;
    }
    expect((err as { code?: string }).code).toBe("write_failed");
    expect(readFileSync(join(dir, ".kvdiff-same.tmp"), "utf8")).toBe("not ours");
    expect(existsSync(out)).toBe(false);
  });

  it("an existing target still gives output_exists without --force, and our temp file is gone", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    writeFileSync(out, "previous");
    let err: unknown;
    try {
      exportShareReport(report, opts(out, false));
    } catch (e) {
      err = e;
    }
    expect((err as { code?: string }).code).toBe("output_exists");
    expect(readdirSync(dir)).toEqual(["r.md"]);
    expect(readFileSync(out, "utf8")).toBe("previous");
  });

  it("the no-clobber path is the hard link: EEXIST from it is output_exists, with no fallback create", () => {
    // An io spy, not a real link probe, so a filesystem without hard links cannot fail this test.
    const dir = tempDir();
    const out = join(dir, "r.md");
    writeFileSync(out, "previous");
    const calls: string[] = [];
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      createExclusive: (path, mode) => {
        calls.push(path === out ? "create-target" : "create-temp");
        return defaultShareExportIo.createExclusive(path, mode);
      },
      link: () => {
        calls.push("link");
        throw Object.assign(new Error("EEXIST: file already exists, link"), { code: "EEXIST" });
      },
    };
    let err: unknown;
    try {
      exportShareReport(report, opts(out, false, io));
    } catch (e) {
      err = e;
    }
    expect((err as { code?: string }).code).toBe("output_exists");
    expect(calls).toEqual(["create-temp", "link"]);
    expect(readdirSync(dir)).toEqual(["r.md"]);
  });
});
