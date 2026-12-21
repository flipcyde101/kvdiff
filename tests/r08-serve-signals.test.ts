import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";

/*
 * Neon R08: serve, ui and --demo waited for SIGINT or SIGTERM only. Closing the terminal (SIGHUP)
 * or Ctrl+Break on Windows (SIGBREAK) ended the process at once, leaving the UI token files on
 * disk, and a second Ctrl+C during cleanup cut it short. They now use the same shutdown handling
 * as wrap mode: every shutdown signal starts the cleanup, later ones are ignored until it is done,
 * and no listener is left behind.
 */

const SIGNALS: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP"];
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const listenerCounts = () => SIGNALS.map((s) => process.listenerCount(s));

async function start(argv: string[]) {
  const home = mkdtempSync(join(tmpdir(), "kv-r08-"));
  dirs.push(home);
  let ready!: () => void;
  const started = new Promise<void>((r) => (ready = r));
  const run = main(argv, { ...process.env, KVDIFF_HOME: home }, {
    log: (msg) => {
      if (msg.includes("Session API token for scripts")) ready();
    },
    isInteractive: () => false,
  });
  await started;
  return { home, run, tokenFiles: () => readdirSync(home).filter((f) => f.startsWith("ui-token")) };
}

describe("R08: serve, ui and --demo stop cleanly on every shutdown signal", () => {
  it.each(
    SIGNALS.flatMap((signal) => [
      [signal, ["serve", "--port", "0", "--db", ":memory:"]],
      [signal, ["ui", "--port", "0", "--db", ":memory:"]],
      [signal, ["--demo", "--port", "0"]],
    ]) as Array<[NodeJS.Signals, string[]]>
  )("%s ends %j with its token files removed", async (signal, argv) => {
    const before = listenerCounts();
    const { run, tokenFiles, home } = await start(argv);
    expect(existsSync(home)).toBe(true);
    expect(tokenFiles().length).toBeGreaterThan(0);
    process.emit(signal as "SIGINT");
    // A second signal during cleanup is taken by kvdiff, not by the default handler.
    expect(process.listenerCount(signal)).toBeGreaterThan(0);
    process.emit("SIGINT");
    await run;
    expect(tokenFiles()).toEqual([]);
    expect(listenerCounts()).toEqual(before);
  });
});
