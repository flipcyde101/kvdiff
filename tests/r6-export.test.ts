import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultShareExportIo, exportShareReport, type ShareExportIo } from "../src/report/export.js";
import type { SessionSummary, TurnSummary } from "../src/types.js";

/*
 * A10 / C03 / 6A08 / 6A09 (round 6): one publication algorithm, and cleanup removes only the
 * uniquely named temp file this call created, never the destination. Where hard links are
 * unavailable, the temp file is removed before the destination is created (one copy on disk at a
 * time), and a failed direct write always says, in its message and its structured details, that
 * a partly written destination may remain.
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

describe("6A08 (round 6): the no-link fallback never holds two copies", () => {
  it("removes its temp file before creating the destination", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    const atDestinationCreate: string[][] = [];
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      ...noLinks,
      createExclusive: (p, m) => {
        if (p === out) atDestinationCreate.push(readdirSync(dir));
        return defaultShareExportIo.createExclusive(p, m);
      },
    };
    exportShareReport(report, opts(out, false, io));
    expect(atDestinationCreate).toEqual([[]]);
    expect(readdirSync(dir)).toEqual(["r.md"]);
    expect(readFileSync(out, "utf8")).toContain("kvdiff cache report");
  });
});

describe("6A09 / C03 (round 6): a failed direct write is reported, and the destination is never removed", () => {
  it("a partial destination stays and the error says so in text and details", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      ...noLinks,
      write: (fd, data) => {
        if (readdirSync(dir).includes("r.md")) {
          writeSync(fd, data.slice(0, 5));
          throw errno("EIO", "write");
        }
        defaultShareExportIo.write(fd, data);
      },
    };
    const err = caught(() => exportShareReport(report, opts(out, false, io)));
    expect(err.code).toBe("write_failed");
    expect(err.details?.errno).toBe("EIO");
    expect(err.details?.partialOutput).toBe(true);
    expect(err.message).toMatch(/partly written/);
    expect(readdirSync(dir)).toEqual(["r.md"]);
  });

  it("another export's report published at the path during the failure survives", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      ...noLinks,
      write: (fd, data) => {
        if (readdirSync(dir).includes("r.md")) {
          // Export B replaces the path (A's file moved aside first: Windows will not rename over
          // an open file), then A's write fails.
          renameSync(out, join(dir, "a-moved"));
          writeFileSync(join(dir, "b.tmp"), "export B");
          renameSync(join(dir, "b.tmp"), out);
          throw errno("EIO", "write");
        }
        defaultShareExportIo.write(fd, data);
      },
    };
    expect(caught(() => exportShareReport(report, opts(out, false, io))).code).toBe("write_failed");
    expect(readFileSync(out, "utf8")).toBe("export B");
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
