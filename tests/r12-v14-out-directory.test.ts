import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportShareReport } from "../src/report/export.js";
import type { SessionSummary, TurnSummary } from "../src/types.js";

/*
 * Neon round 6 V14: `--out reports/` (no such folder) wrote a regular file named `reports`, since
 * resolving drops the trailing separator; `--out .` or an existing folder wrote a temp file into its
 * parent, then reported output_exists and suggested --force, which would try to rename over the
 * folder. A path that names a folder is now write_failed (EISDIR) before anything is written.
 */

const session = { id: "s", label: "s", command: null, healed: false, createdAtMs: Date.UTC(2026, 11, 18), turnCount: 0 } as unknown as SessionSummary;
const report = { session, turns: [] as TurnSummary[] };

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "kvdiff-v14-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "work");
  mkdirSync(join(cwd, "existing"), { recursive: true });
  return { root, cwd };
}

function run(cwd: string, outPath: string, force = false) {
  try {
    exportShareReport(report, { format: "md", outPath, force, includeExcerpts: false, version: "9.9.9", cwd });
    return null;
  } catch (err) {
    return err as { code?: string; details?: { errno?: string | null } };
  }
}

describe("V14: --out that names a folder", () => {
  const outs = ["reports/", ".", "existing", "./existing/", ...(process.platform === "win32" ? ["reports\\"] : [])];
  for (const out of outs) {
    for (const force of [false, true]) {
      it(`${JSON.stringify(out)}${force ? " with --force" : ""}`, () => {
        const { root, cwd } = setup();
        const err = run(cwd, out, force);
        expect(err?.code).toBe("write_failed");
        expect(existsSync(join(cwd, "reports"))).toBe(false);
        // Nothing written anywhere: no report, no temp file in the folder or its parent.
        expect(readdirSync(cwd)).toEqual(["existing"]);
        expect(readdirSync(join(cwd, "existing"))).toEqual([]);
        expect(readdirSync(root)).toEqual(["work"]);
      });
    }
  }

  it("control: a file path is written", () => {
    const { cwd } = setup();
    expect(run(cwd, "existing/r.md")).toBeNull();
    expect(statSync(join(cwd, "existing", "r.md")).isFile()).toBe(true);
  });
});
