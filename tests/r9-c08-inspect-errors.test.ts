import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultShareExportIo, exportShareReport, type ShareExportIo } from "../src/report/export.js";
import type { SessionSummary, TurnSummary } from "../src/types.js";

/*
 * Astra round 9 C08: where the location has no hard links, the exporter looks at the destination
 * to choose between `output_exists` and `publish_unsupported`. That look turned every failure into
 * "nothing there", so an EIO or EACCES while inspecting gave `publish_unsupported` and its advice
 * to pass --force. Only a real absence (ENOENT, ENOTDIR) means nothing is there now; any other
 * failure is the `write_failed` it is, with its errno.
 */

const session = { id: "s", label: "s", command: null, healed: false, createdAtMs: Date.UTC(2026, 11, 18), turnCount: 0 } as unknown as SessionSummary;
const report = { session, turns: [] as TurnSummary[] };
const errno = (code: string) => Object.assign(new Error(`${code}: op`), { code });

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-c08-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function caught(f: () => unknown): { code?: string; message: string; details?: Record<string, unknown> } {
  try {
    f();
  } catch (e) {
    return e as { code?: string; message: string; details?: Record<string, unknown> };
  }
  throw new Error("expected a failure");
}

/** No hard links here, and inspecting the destination fails with `inspect` (or works when undefined). */
const io = (inspect?: string): ShareExportIo => ({
  ...defaultShareExportIo,
  link: () => {
    throw errno("EPERM");
  },
  ...(inspect === undefined
    ? {}
    : {
        inspect: () => {
          throw errno(inspect);
        },
      }),
});
const run = (out: string, fs: ShareExportIo) =>
  caught(() => exportShareReport(report, { format: "md", outPath: out, force: false, includeExcerpts: false, version: "9.9.9", io: fs }));

describe("C08: an inspection failure is a write failure, not a missing file", () => {
  it.each(["EIO", "EACCES", "ELOOP", "ENAMETOOLONG"])("%s while inspecting is write_failed with its errno", (code) => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    const err = run(out, io(code));
    expect(err.code).toBe("write_failed");
    expect(err.details).toEqual({ path: out, errno: code });
    expect(err.message).not.toContain("--force");
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(["ENOENT", "ENOTDIR"])("control: %s means nothing is there (publish_unsupported)", (code) => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    const err = run(out, io(code));
    expect(err.code).toBe("publish_unsupported");
    expect(err.details).toEqual({ path: out, errno: "EPERM" });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("control: the default inspection still finds a file that is there (output_exists)", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    writeFileSync(out, "previous");
    expect(run(out, io()).code).toBe("output_exists");
    expect(readdirSync(dir)).toEqual(["r.md"]);
  });

  it("control: the default inspection still finds nothing at a free path (publish_unsupported)", () => {
    const dir = tempDir();
    expect(run(join(dir, "r.md"), io()).code).toBe("publish_unsupported");
  });
});
