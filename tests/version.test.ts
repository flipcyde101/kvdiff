import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { KVDIFF_VERSION } from "../src/cli.js";

const root = process.cwd();
const pkgVersion = (JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { version: string }).version;

describe("--version reports package.json metadata", () => {
  it("exports the package.json version from src/cli.ts", () => {
    expect(KVDIFF_VERSION).toBe(pkgVersion);
  });

  it("does not keep a second hardcoded copy of the version string in src/cli.ts", () => {
    const src = readFileSync(resolve(root, "src", "cli.ts"), "utf8");
    expect(src).not.toContain(`"${pkgVersion}"`);
  });

  it("prints the package.json version from the built dist/cli.js (both flags)", () => {
    const cliPath = resolve(root, "dist", "cli.js");
    for (const flag of ["--version", "-v"]) {
      const out = execFileSync(process.execPath, [cliPath, flag], { encoding: "utf8" }).trim();
      expect(out).toBe(`kvdiff v${pkgVersion}`);
    }
  });
});
