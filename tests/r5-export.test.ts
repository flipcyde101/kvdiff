import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultShareExportIo, exportShareReport, type ShareExportIo } from "../src/report/export.js";
import type { SessionSummary, TurnSummary } from "../src/types.js";

/*
 * A10 / C03 / C08 (round 5): one publication algorithm. A uniquely named, synced temp file in the
 * destination directory, then a hard link (no-clobber, atomic) or a rename (--force). Where hard
 * links are unsupported the export is refused (round 7; it used to create the destination
 * exclusively and write into it, which was not atomic). Only a file this process created is ever
 * removed, and ordinary filesystem errors keep their own code.
 */

const session = { id: "s", label: "s", command: null, healed: false, createdAtMs: Date.UTC(2026, 11, 18), turnCount: 0 } as unknown as SessionSummary;
const report = { session, turns: [] as TurnSummary[] };
const opts = (outPath: string, force: boolean, io?: ShareExportIo) => ({ format: "md" as const, outPath, force, includeExcerpts: false, version: "9.9.9", io });

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r5-export-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const errno = (code: string, what = "op") => Object.assign(new Error(`${code}: ${what}`), { code });
function caught(f: () => unknown): { code?: string; message: string; details?: Record<string, unknown> } {
  try {
    f();
  } catch (e) {
    return e as { code?: string; message: string; details?: Record<string, unknown> };
  }
  throw new Error("expected a failure");
}

describe("C03 (round 5): cleanup never removes another export's published report", () => {
  // Round 7 (A10): without hard links A no longer writes the destination at all, so there is no
  // file of A's at the path for B to replace; B's report is simply found there and left alone.
  it("a concurrent forced publication where links are unsupported survives", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      link: () => {
        // Another export publishes at the path (by rename) just as A tries to.
        const other = join(dir, "b.tmp");
        writeFileSync(other, "export B");
        renameSync(other, out);
        throw errno("ENOTSUP", "link");
      },
    };
    const err = caught(() => exportShareReport(report, opts(out, false, io)));
    expect(err.code).toBe("output_exists");
    expect(readFileSync(out, "utf8")).toBe("export B");
    expect(readdirSync(dir)).toEqual(["r.md"]);
  });

  it("the temp file is removed exactly once, and never after a successful rename", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    writeFileSync(out, "previous");
    const tmpNames: string[] = [];
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      tempName: () => {
        const n = defaultShareExportIo.tempName();
        tmpNames.push(n);
        return n;
      },
      rename: (from, to) => {
        defaultShareExportIo.rename(from, to);
        // Someone else now creates a file under the consumed temp name: it must survive.
        writeFileSync(from, "not ours");
      },
    };
    exportShareReport(report, opts(out, true, io));
    expect(readFileSync(join(dir, tmpNames[0]), "utf8")).toBe("not ours");
    expect(readFileSync(out, "utf8")).toContain("kvdiff cache report");
  });
});

describe("C08 (round 5): ordinary filesystem failures keep write_failed and their errno", () => {
  for (const code of ["ENAMETOOLONG", "ENOSPC", "EACCES", "EIO", "ENOENT"]) {
    it(`${code} from the hard link is write_failed, with no fallback`, () => {
      const dir = tempDir();
      const out = join(dir, "r.md");
      let creates = 0;
      const io: ShareExportIo = {
        ...defaultShareExportIo,
        createExclusive: (p, m) => {
          creates++;
          return defaultShareExportIo.createExclusive(p, m);
        },
        link: () => {
          throw errno(code, "link");
        },
      };
      const err = caught(() => exportShareReport(report, opts(out, false, io)));
      expect(err.code).toBe("write_failed");
      expect(err.details?.errno).toBe(code);
      expect(creates).toBe(1); // only the temp file: the destination was never created directly
      expect(readdirSync(dir)).toEqual([]);
    });
  }

  // Round 7 (A10): the refusal comes from the unsupported link itself; the destination is never
  // created, so there is no second create whose error could be reported instead.
  it("publish_unsupported when the location has no hard links, without creating the destination", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    let creates = 0;
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      link: () => {
        throw errno("ENOTSUP", "link");
      },
      createExclusive: (p, m) => {
        if (++creates === 2) throw errno("ENAMETOOLONG", "open");
        return defaultShareExportIo.createExclusive(p, m);
      },
    };
    const err = caught(() => exportShareReport(report, opts(out, false, io)));
    expect(err.code).toBe("publish_unsupported");
    expect(err.details?.errno).toBe("ENOTSUP");
    expect(err.message).toMatch(/another --out/);
    expect(creates).toBe(1); // only the temp file
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a failed forced rename is write_failed with its errno and leaves the old report", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    writeFileSync(out, "previous");
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      rename: () => {
        throw errno("EXDEV", "rename");
      },
    };
    const err = caught(() => exportShareReport(report, opts(out, true, io)));
    expect(err.code).toBe("write_failed");
    expect(err.details?.errno).toBe("EXDEV");
    expect(readFileSync(out, "utf8")).toBe("previous");
    expect(readdirSync(dir)).toEqual(["r.md"]);
  });
});
