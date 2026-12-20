import { describe, it, expect, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "../src/cli.js";
import { DAY, bodyMap, seedMixedAges, snapshot } from "./helpers/prune-fixture.js";

describe("prune CLI (H7)", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
  });

  function tempDb(): string {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-prune-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, "kvdiff.db");
  }

  describe("CLI option rules", () => {
    it("rejects --keep without --bodies-only", () => {
      expect(() => parseArgs(["prune", "--keep", "5"])).toThrow(/--keep.*--bodies-only/);
    });

    it("rejects prune-only options outside prune", () => {
      expect(() => parseArgs(["sessions", "--bodies-only"])).toThrow(/prune/);
      expect(() => parseArgs(["serve", "--older-than", "1d"])).toThrow(/prune/);
      expect(() => parseArgs(["--keep", "1", "--", "claude"])).toThrow(/prune/);
      expect(() => parseArgs(["report", "--dry-run"])).toThrow(/prune/);
    });

    it("parses --dry-run and the documented defaults", () => {
      expect(parseArgs(["prune", "--dry-run"])).toMatchObject({ mode: "prune", dryRun: true, bodiesOnly: false });
      expect(parseArgs(["prune", "--bodies-only", "--older-than", "30d", "--keep", "0"])).toMatchObject({
        bodiesOnly: true,
        olderThanMs: 30 * DAY,
        keepRecentBodies: 0,
      });
      expect(parseArgs(["prune", "--bodies-only"]).keepRecentBodies).toBe(2);
    });
  });

  describe("built CLI end to end", () => {
    const cliPath = resolve(process.cwd(), "dist", "cli.js");

    it("fails before touching SQLite on a conflicting combination, with a JSON error under --json", () => {
      const dbPath = tempDb();
      seedMixedAges(dbPath);
      const before = snapshot(dbPath);
      const res = spawnSync(process.execPath, [cliPath, "prune", "--keep", "5", "--db", dbPath, "--json"], {
        encoding: "utf8",
      });
      expect(res.status).not.toBe(0);
      const err = JSON.parse(res.stdout) as { error: string; message: string };
      expect(err.error).toBe("invalid_arguments");
      expect(err.message).toMatch(/--bodies-only/);
      expect(snapshot(dbPath)).toEqual(before);

      const plain = spawnSync(process.execPath, [cliPath, "prune", "--keep", "5", "--db", dbPath], { encoding: "utf8" });
      expect(plain.status).not.toBe(0);
      expect(plain.stderr).toMatch(/--keep.*--bodies-only/);
    });

    it("prune --dry-run --json previews, then the real run deletes the same set and reports counts", () => {
      const dbPath = tempDb();
      seedMixedAges(dbPath);
      const before = snapshot(dbPath);
      const preview = JSON.parse(
        execFileSync(process.execPath, [cliPath, "prune", "--older-than", "30d", "--dry-run", "--db", dbPath, "--json"], {
          encoding: "utf8",
        })
      ) as { dryRun: boolean; target: string; sessionsDeleted: number; turnsDeleted: number; sessions: Array<{ sessionId: string }> };
      expect(preview).toMatchObject({ dryRun: true, target: "sessions", sessionsDeleted: 1, turnsDeleted: 3 });
      expect(preview.sessions.map((s) => s.sessionId)).toEqual(["old"]);
      expect(snapshot(dbPath)).toEqual(before);

      const real = JSON.parse(
        execFileSync(process.execPath, [cliPath, "prune", "--older-than", "30d", "--db", dbPath, "--json"], {
          encoding: "utf8",
        })
      ) as typeof preview;
      expect(real).toMatchObject({ dryRun: false, sessionsDeleted: 1, turnsDeleted: 3 });
      expect(real.sessions).toEqual(preview.sessions);
    });

    it("prune --bodies-only --older-than 30d --keep 0 keeps today's bodies and prints counts", () => {
      const dbPath = tempDb();
      seedMixedAges(dbPath);
      const out = execFileSync(
        process.execPath,
        [cliPath, "prune", "--bodies-only", "--older-than", "30d", "--keep", "0", "--db", dbPath],
        { encoding: "utf8" }
      );
      expect(out).toMatch(/Cleared 5 stored request bodies/);
      // N6: body removals and excerpt clearing are reported separately
      expect(out).toMatch(/- \S+: bodies of turns \d/);
      expect(out).toMatch(/Diagnosis excerpts cleared: \d+ turn\(s\), counting turns that keep their own body/);
      expect(bodyMap(dbPath, "fresh")).toEqual({ 1: true, 2: true, 3: true });
      expect(bodyMap(dbPath, "revived")[3]).toBe(true);
    });

    it("documents the prune option rules in --help", () => {
      const help = execFileSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
      expect(help).toContain("--dry-run");
      expect(help).toMatch(/--keep.*requires --bodies-only/);
      expect(help).toMatch(/latest turn/i);
      expect(help).toMatch(/in any turn that used it as its baseline, which can be a turn that KEEPS its own body/);
    });
  });
});
