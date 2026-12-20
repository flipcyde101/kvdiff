import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { defaultShareExportIo, exportShareReport, type ShareExportIo } from "../src/report/export.js";
import type { SessionSummary, TurnSummary } from "../src/types.js";

/*
 * A10 / 7A02 (round 7): a report file is published in one atomic step or not at all.
 * Without --force that step is a hard link (it fails when anything is at the path). Where the
 * location has no hard links, kvdiff used to create the destination itself and write the report
 * into it: a reader could see it half written, a failed write or a crash left a partial file, and
 * the recovery text told the user to delete a path that another export might own by then.
 * Now it refuses (`publish_unsupported`) before the destination is created.
 */

const session = { id: "s", label: "s", command: null, healed: false, createdAtMs: Date.UTC(2026, 11, 18), turnCount: 0 } as unknown as SessionSummary;
const report = { session, turns: [] as TurnSummary[] };
const opts = (outPath: string, force: boolean, io?: ShareExportIo) => ({ format: "md" as const, outPath, force, includeExcerpts: false, version: "9.9.9", io });

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  vi.restoreAllMocks();
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-a10-"));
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

/** An io without hard links that records which paths were created or written directly. */
function noLinks(code: string): { io: ShareExportIo; created: string[]; links: number } {
  const state = { created: [] as string[], links: 0 };
  const io: ShareExportIo = {
    ...defaultShareExportIo,
    createExclusive: (p, m) => {
      state.created.push(p);
      return defaultShareExportIo.createExclusive(p, m);
    },
    link: () => {
      state.links++;
      throw errno(code, "link");
    },
  };
  return {
    io,
    get created() {
      return state.created;
    },
    get links() {
      return state.links;
    },
  };
}

const UNSUPPORTED = ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK", ...(process.platform === "win32" ? ["EISDIR"] : [])];

describe("A10: no hard links, no --force", () => {
  for (const code of UNSUPPORTED) {
    it(`${code} from the link is publish_unsupported and the destination is never created`, () => {
      const dir = tempDir();
      const out = join(dir, "r.md");
      const fs = noLinks(code);
      const err = caught(() => exportShareReport(report, opts(out, false, fs.io)));
      expect(err.code).toBe("publish_unsupported");
      expect(err.details).toEqual({ path: out, errno: code });
      expect(err.message).toContain("--force");
      expect(err.message).toContain("another --out");
      expect(err.message).toContain("Nothing was written");
      // only the temp file was ever created, and it is gone
      expect(fs.created).toHaveLength(1);
      expect(fs.created[0]).not.toBe(out);
      expect(readdirSync(dir)).toEqual([]);
    });
  }

  it("a file already at the path is output_exists and stays as it was", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    writeFileSync(out, "previous");
    const fs = noLinks("EPERM");
    const err = caught(() => exportShareReport(report, opts(out, false, fs.io)));
    expect(err.code).toBe("output_exists");
    expect(readFileSync(out, "utf8")).toBe("previous");
    expect(readdirSync(dir)).toEqual(["r.md"]);
    expect(fs.created).not.toContain(out);
  });

  it("a report another export publishes at the path meanwhile is never touched", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    const io: ShareExportIo = {
      ...defaultShareExportIo,
      link: () => {
        writeFileSync(out, "export B"); // B publishes while A is about to
        throw errno("ENOTSUP", "link");
      },
    };
    const err = caught(() => exportShareReport(report, opts(out, false, io)));
    expect(err.code).toBe("output_exists");
    expect(readFileSync(out, "utf8")).toBe("export B");
    expect(readdirSync(dir)).toEqual(["r.md"]);
  });

  it("--force still publishes there, by rename, without trying a link", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    const fs = noLinks("ENOTSUP");
    const res = exportShareReport(report, opts(out, true, fs.io));
    expect(res.path).toBe(out);
    expect(fs.links).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("kvdiff cache report");
    expect(readdirSync(dir)).toEqual(["r.md"]);
  });
});

describe("7A02: no failure leaves a partial destination or asks the user to delete one", () => {
  const failures: Array<[string, (out: string) => ShareExportIo, boolean]> = [
    ["links unsupported", () => noLinks("ENOTSUP").io, false],
    [
      "temp write fails",
      () => ({
        ...defaultShareExportIo,
        write: () => {
          throw errno("ENOSPC", "write");
        },
      }),
      false,
    ],
    [
      "link fails with an ordinary error",
      () => ({
        ...defaultShareExportIo,
        link: () => {
          throw errno("EIO", "link");
        },
      }),
      false,
    ],
    [
      "forced rename fails",
      () => ({
        ...defaultShareExportIo,
        rename: () => {
          throw errno("EIO", "rename");
        },
      }),
      true,
    ],
  ];
  for (const [name, makeIo, force] of failures) {
    it(`${name}: nothing at the destination, no partialOutput, no delete advice`, () => {
      const dir = tempDir();
      const out = join(dir, "r.md");
      const err = caught(() => exportShareReport(report, opts(out, force, makeIo(out))));
      expect(["publish_unsupported", "write_failed"]).toContain(err.code);
      expect(err.details).not.toHaveProperty("partialOutput");
      expect(err.message).not.toMatch(/partly written|delete|remove it/i);
      expect(readdirSync(dir)).toEqual([]);
    });
  }

  it("the help text no longer describes an in-place write or tells the user to delete the destination", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(String(line)));
    await main(["--help"], {});
    const help = lines.join("\n");
    expect(help).toContain("publish_unsupported");
    expect(help).not.toMatch(/delete it before retrying|partialOutput|written in\s+place/);
    expect(help).toMatch(/hard links/);
  });
});
