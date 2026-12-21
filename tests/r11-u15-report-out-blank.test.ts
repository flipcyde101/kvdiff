import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli.js";
import { exportShareReport } from "../src/report/export.js";
import { ShareReportError } from "../src/report/share.js";
import type { SessionSummary, TurnSummary } from "../src/types.js";

/**
 * Neon U15: `kvdiff report --format md --out ""` (an unset `--out "$OUT"`) resolved to the current
 * directory, wrote a temp file into its parent and then reported that the directory "already
 * exists". A blank --out is refused before anything is written, like a blank --host or --path.
 */

const session = { id: "s", label: "s", command: null, healed: false, createdAtMs: Date.UTC(2026, 11, 18), turnCount: 0 } as unknown as SessionSummary;
const report = { session, turns: [] as TurnSummary[] };

describe("U15: a blank --out is refused", () => {
  it("the CLI refuses it", () => {
    for (const out of ["", "   "]) expect(() => parseArgs(["report", "--format", "md", "--out", out])).toThrow(/Invalid --out/);
  });

  it("exportShareReport refuses it, writing nothing", () => {
    for (const outPath of ["", " "]) {
      let err: unknown;
      try {
        exportShareReport(report, { format: "md", outPath, force: true, includeExcerpts: false, version: "9.9.9", io: { createExclusive: () => { throw new Error("written"); } } as never });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ShareReportError);
      expect((err as ShareReportError).code).toBe("write_failed");
      expect((err as ShareReportError).message).toMatch(/output path is empty/);
    }
  });

  it("control: a real path parses", () => {
    expect(parseArgs(["report", "--format", "md", "--out", "r.md"]).outPath).toBe("r.md");
  });
});
