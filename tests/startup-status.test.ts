import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describeRequestMutations } from "../src/cli.js";

const off = { heal: false, healCacheKey: false, healTimestamps: false };

describe("startup status lists every active request mutation (L4)", () => {
  it("says passthrough only when no mutation flag is on", () => {
    expect(describeRequestMutations(off)).toMatch(/passthrough/);
  });

  it.each([
    [{ ...off, heal: true }, "--heal"],
    [{ ...off, healTimestamps: true }, "--heal-timestamps"],
    [{ ...off, healCacheKey: true }, "--heal-cache-key"],
  ])("reports %o as mutating, naming %s", (flags, flag) => {
    const status = describeRequestMutations(flags);
    expect(status).not.toMatch(/passthrough/);
    expect(status).toContain("HEAL ON");
    expect(status).toContain(flag);
  });

  it("--heal is described as lossless tool reordering, never schema canonicalization (removed in 0.2)", () => {
    const status = describeRequestMutations({ ...off, heal: true });
    expect(status).toBe("HEAL ON: tool reordering by name (--heal)");
    expect(status).not.toMatch(/schema|canonicali/i);
  });

  it("lists all enabled transformations together", () => {
    const status = describeRequestMutations({ heal: true, healCacheKey: true, healTimestamps: true });
    expect(status).toMatch(/--heal(?![-\w])/);
    expect(status).toContain("--heal-timestamps");
    expect(status).toContain("--heal-cache-key");
  });

  it("wrap mode with only --heal-cache-key does not announce passthrough", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-startup-"));
    try {
      const res = spawnSync(
        process.execPath,
        [resolve(process.cwd(), "dist", "cli.js"), "--heal-cache-key", "--db", join(dir, "k.db"), "--", process.execPath, "-e", ""],
        { encoding: "utf8" }
      );
      expect(res.status).toBe(0);
      const line = res.stderr.split(/\r?\n/).find((l) => l.includes("Wrapping")) ?? "";
      expect(line).toContain("--heal-cache-key");
      expect(line).not.toMatch(/passthrough/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
