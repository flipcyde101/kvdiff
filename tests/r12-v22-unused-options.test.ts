import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli.js";

/*
 * Neon V22: --help says anything kvdiff would not use is an error, but proxy, storage and --json
 * options were silently ignored by commands that do not read them.
 */

const env = {} as NodeJS.ProcessEnv;

describe("V22: an option the command does not read is an error", () => {
  const rejected: Array<[string[], RegExp]> = [
    [["--demo", "--db", "./my.db"], /"kvdiff --demo" does not use --db/],
    [["--demo", "--heal-timestamps", "--heal-cache-key", "--no-store-body"], /--heal-cache-key, --heal-timestamps, --no-store-body/],
    [["sessions", "--heal", "--port", "9999"], /"kvdiff sessions" does not use --port, --heal; remove them/],
    [["report", "--upstream-openai", "https://api.openai.com"], /"kvdiff report" does not use --upstream-openai/],
    [["prune", "--older-than", "7d", "--route-prefix", "/x"], /"kvdiff prune" does not use --route-prefix/],
    [["audit-logs", "--db", "./my.db"], /"kvdiff audit-logs" does not use --db/],
    [["serve", "--json"], /"kvdiff serve" does not use --json/],
    [["ui", "--json"], /"kvdiff ui" does not use --json/],
    [["--json", "--", "node", "-v"], /"kvdiff \[options\] -- <command\.\.\.>" does not use --json/],
  ];
  for (const [argv, message] of rejected) {
    it(argv.join(" "), () => {
      expect(() => parseArgs(argv, env)).toThrow(message);
    });
  }

  const accepted: string[][] = [
    ["--demo", "--port", "0", "--host", "127.0.0.1", "--heal"],
    ["serve", "--port", "0", "--db", "k.db", "--heal", "--heal-cache-key", "--heal-timestamps", "--no-store-body", "--route-prefix", "/kv"],
    ["ui", "--db", "k.db", "--upstream-anthropic", "https://api.anthropic.com"],
    ["--db", "k.db", "--heal", "--", "node", "-v"],
    ["sessions", "--db", "k.db", "--json"],
    ["report", "--db", "k.db", "--json"],
    ["prune", "--db", "k.db", "--older-than", "7d", "--json"],
    ["audit-logs", "--json"],
  ];
  for (const argv of accepted) {
    it(`control: ${argv.join(" ")}`, () => {
      expect(() => parseArgs(argv, env)).not.toThrow();
    });
  }
});
