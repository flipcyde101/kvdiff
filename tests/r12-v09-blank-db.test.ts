import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/cli.js";
import { KvStore } from "../src/store.js";

/*
 * Neon round 6 V09: `--db ""` (an unset `--db "$KVDIFF_DB"`) opened SQLite's private temporary
 * database, which is deleted on close: a whole session was recorded and silently thrown away.
 * `--db "   "` created a whitespace-named file in the current directory.
 * It is refused, by KvStore too.
 */

describe("V09: a blank --db is refused", () => {
  it("the CLI refuses it, in every mode that opens a database", () => {
    for (const db of ["", "   "]) {
      for (const argv of [["serve", "--db", db], ["sessions", "--db", db], ["--db", db, "--", "agent"], ["report", "--db", db]]) {
        expect(() => parseArgs(argv), JSON.stringify(argv)).toThrow(/Invalid --db/);
      }
    }
  });

  it("KvStore refuses it", () => {
    for (const db of ["", " \t"]) expect(() => new KvStore(db)).toThrow(/database path is empty/);
  });

  it("control: a real path and :memory: open", () => {
    const dir = mkdtempSync(join(tmpdir(), "kv-v09-"));
    try {
      expect(parseArgs(["sessions", "--db", join(dir, "k.db")]).dbPath).toBe(join(dir, "k.db"));
      new KvStore(join(dir, "k.db")).close();
      new KvStore(":memory:").close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
