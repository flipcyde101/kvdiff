import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultShareExportIo, exportShareReport, type ShareExportIo } from "../src/report/export.js";
import type { SessionSummary, TurnSummary } from "../src/types.js";

/*
 * A10 / C03 / 6A08 / 6A09 (round 6): one publication algorithm, and cleanup removes only the
 * uniquely named temp file this call created, never the destination. Round 7 (A10 / 7A02): where
 * hard links are unavailable the export is refused before the destination is created, so the
 * round 6 concerns hold by construction: there is never a second copy (6A08) and never a partly
 * written destination to report or to clean up (6A09).
 */

const session = { id: "s", label: "s", command: null, healed: false, createdAtMs: Date.UTC(2026, 11, 18), turnCount: 0 } as unknown as SessionSummary;
const report = { session, turns: [] as TurnSummary[] };
const opts = (outPath: string, force: boolean, io?: ShareExportIo) => ({ format: "md" as const, outPath, force, includeExcerpts: false, version: "9.9.9", io });

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r6-export-"));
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
const noLinks: Pick<ShareExportIo, "link"> = {
  link: () => {
    throw errno("ENOTSUP", "link");
  },
};

describe("6A08 (round 6): without hard links there is never a second copy", () => {
  it("the destination is never created: the only file ever on disk is the temp file, and it is removed", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    const created: string[] = [];
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      ...noLinks,
      createExclusive: (p, m) => {
        created.push(p);
        return defaultShareExportIo.createExclusive(p, m);
      },
    };
    expect(caught(() => exportShareReport(report, opts(out, false, io))).code).toBe("publish_unsupported");
    expect(created).toHaveLength(1);
    expect(created).not.toContain(out);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("6A09 / C03 (round 6): no direct write, so no partial destination, and the destination is never removed", () => {
  it("a write is never made into the destination, and no error reports partial output", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    let writesWithDestination = 0;
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      ...noLinks,
      write: (fd, data) => {
        if (readdirSync(dir).includes("r.md")) writesWithDestination++;
        defaultShareExportIo.write(fd, data);
      },
    };
    const err = caught(() => exportShareReport(report, opts(out, false, io)));
    expect(err.code).toBe("publish_unsupported");
    expect(err.details?.errno).toBe("ENOTSUP");
    expect(err.details?.partialOutput).toBeUndefined();
    expect(err.message).not.toMatch(/partly written|delete/);
    expect(writesWithDestination).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("another export's report published at the path during the attempt survives", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      ...noLinks,
      write: (fd, data) => {
        // Export B publishes at the path (by rename) while A is writing its temp file.
        writeFileSync(join(dir, "b.tmp"), "export B");
        renameSync(join(dir, "b.tmp"), out);
        defaultShareExportIo.write(fd, data);
      },
    };
    expect(caught(() => exportShareReport(report, opts(out, false, io))).code).toBe("output_exists");
    expect(readFileSync(out, "utf8")).toBe("export B");
    expect(readdirSync(dir)).toEqual(["r.md"]);
  });

  it("a write failure before the destination exists reports no partial output", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      write: () => {
        throw errno("ENOSPC", "write");
      },
    };
    const err = caught(() => exportShareReport(report, opts(out, false, io)));
    expect(err.code).toBe("write_failed");
    expect(err.details?.partialOutput).toBeUndefined();
    expect(readdirSync(dir)).toEqual([]);
  });
});
