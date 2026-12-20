import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { constants as osConstants, tmpdir } from "node:os";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runWrappedCommand, signalExitCode } from "../src/launcher/spawn.js";
import { main } from "../src/cli.js";
import { closeServer, deferred, startMockUpstream, waitFor, withTimeout } from "./helpers/http.js";

/**
 * N19: signals around a wrapped command.
 * - A child ended by a signal exits with 128 + the signal's number, not always 130.
 * - On Windows the console delivers Ctrl+C to the child and everything it started; kvdiff must
 *   not also terminate the child, which for a batch file is cmd.exe: the program behind it would
 *   be left running.
 * - A signal that arrives after the command has exited, while kvdiff waits for turn recordings,
 *   must not end kvdiff before it removed its token file.
 */

const win = process.platform === "win32";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
  process.exitCode = undefined;
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-n19-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A node script that announces itself by creating `started`, then stays alive for `ms`. */
const waiter = (ms: number) =>
  `require("fs").writeFileSync(process.argv[1], "");setTimeout(() => { require("fs").writeFileSync(process.argv[2], ""); }, ${ms});`;

describe("N19: exit status of a child a signal ended", () => {
  it("is 128 + the signal number", () => {
    expect(signalExitCode("SIGINT")).toBe(130);
    expect(signalExitCode("SIGTERM")).toBe(143);
    expect(signalExitCode("SIGKILL")).toBe(137);
    expect(signalExitCode("SIGSEGV")).toBe(128 + osConstants.signals.SIGSEGV);
    expect(signalExitCode("SIGHUP")).toBe(129);
  });

  it("a wrapped command ended by SIGTERM exits 143, not 130", async () => {
    const dir = tempDir();
    const started = join(dir, "started");
    const run = runWrappedCommand({
      command: [process.execPath, "-e", waiter(20_000), started, join(dir, "done")],
      proxyUrl: "http://127.0.0.1:4318",
      sessionId: "s",
    });
    await waitFor(() => existsSync(started), 10_000, "the wrapped command to start");
    process.emit("SIGTERM");
    expect(await withTimeout(run, 10_000, "the wrapped command to end")).toBe(143);
    expect(existsSync(join(dir, "done"))).toBe(false);
  });
});

describe.runIf(win)("N19: Ctrl+C on Windows is left to the console", () => {
  it("kvdiff does not terminate cmd.exe under a batch file: the program behind it finishes", async () => {
    const dir = tempDir();
    const started = join(dir, "started");
    const done = join(dir, "done");
    const script = join(dir, "agent.js");
    // Run as a file, so the paths are argv[2] and argv[3] (argv[1] is the script itself).
    writeFileSync(
      script,
      'const fs = require("fs"); fs.writeFileSync(process.argv[2], ""); setTimeout(() => fs.writeFileSync(process.argv[3], ""), 1500);'
    );
    const batch = join(dir, "agent.cmd");
    writeFileSync(batch, `@echo off\r\n"${process.execPath}" "${script}" %*\r\nexit /b 7\r\n`);
    const run = runWrappedCommand({ command: [batch, started, done], proxyUrl: "http://127.0.0.1:4318", sessionId: "s" });
    let ended = false;
    void run.then(() => (ended = true));
    await waitFor(() => existsSync(started), 10_000, "the program behind the batch file to start");
    // What Node raises for the console's Ctrl+C. The console event itself goes to the child too.
    process.emit("SIGINT");
    await new Promise((r) => setTimeout(r, 400));
    expect(ended, "kvdiff ended the batch file's cmd.exe itself").toBe(false);
    // The batch file ran to its end: the program finished and its own exit code came back.
    expect(await withTimeout(run, 15_000, "the batch file to end")).toBe(7);
    expect(existsSync(done)).toBe(true);
  });

  it("Ctrl+Break is left to the console too", async () => {
    const dir = tempDir();
    const started = join(dir, "started");
    const done = join(dir, "done");
    const run = runWrappedCommand({
      command: [process.execPath, "-e", waiter(1200), started, done],
      proxyUrl: "http://127.0.0.1:4318",
      sessionId: "s",
    });
    await waitFor(() => existsSync(started), 10_000, "the wrapped command to start");
    expect(process.listenerCount("SIGBREAK")).toBeGreaterThan(0);
    process.emit("SIGBREAK");
    expect(await withTimeout(run, 15_000, "the wrapped command to end")).toBe(0);
    expect(existsSync(done)).toBe(true);
    expect(process.listenerCount("SIGBREAK")).toBe(0);
  });
});

describe("N19: a signal while kvdiff waits for turn recordings", () => {
  /** Wrap a command that exits at once while another request of the run is still in flight. */
  async function interruptedRun(extraArgs: string[]) {
    const upstream = await startMockUpstream((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: ping\ndata: {}\n\n"); // then never finishes
    });
    cleanups.push(() => closeServer(upstream.server));
    const dir = tempDir();
    const go = join(dir, "go");
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
    const child = "const fs=require('fs');const t=setInterval(()=>{if(fs.existsSync(process.argv[1])){clearInterval(t);}},20);";
    const before = process.listeners("SIGINT");
    const run = main(
      [...extraArgs, "--db", join(dir, "k.db"), "--upstream-anthropic", upstream.url, "--", process.execPath, "-e", child, go],
      { ...process.env, KVDIFF_HOME: dir },
      { isInteractive: () => false }
    );
    const proxyUrl = await waitFor(() => /via (http:\/\/127\.0\.0\.1:\d+)/.exec(stderr.join(""))?.[1], 10_000, "the wrap banner");
    expect(readdirSync(dir).some((f) => f.startsWith("ui-token"))).toBe(true);
    // A streamed generation of this run that never ends: its recording stays pending.
    const started = deferred();
    const req = http.request(
      `${proxyUrl}/v1/messages`,
      { method: "POST", agent: false, headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" } },
      (res) => {
        res.once("data", () => started.resolve());
        res.on("error", () => {});
      }
    );
    req.on("error", () => {});
    req.end(JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 5, stream: true, messages: [{ role: "user", content: "hi" }] }));
    cleanups.push(() => void req.destroy());
    await withTimeout(started.promise, 5_000, "the request to be in flight");
    // The listeners the launcher holds while the command runs; it removes them when the command exits.
    const forwarders = process.listeners("SIGINT").filter((l) => !before.includes(l));
    expect(forwarders.length).toBeGreaterThan(0);
    writeFileSync(go, ""); // the wrapped command exits 0
    await waitFor(() => forwarders.every((l) => !process.listeners("SIGINT").includes(l)), 10_000, "the wrapped command to exit");
    // kvdiff is now waiting (up to 10 s) for the pending recording.
    return { dir, run, stderr, before: before.length };
  }

  it("cuts the wait short, removes the token file and keeps the command's exit code", async () => {
    const { dir, run, stderr, before } = await interruptedRun([]);
    const at = Date.now();
    process.emit("SIGINT");
    await withTimeout(run, 5_000, "kvdiff to finish after the signal");
    expect(Date.now() - at).toBeLessThan(4_000);
    expect(readdirSync(dir).filter((f) => f.startsWith("ui-token"))).toEqual([]);
    expect(process.exitCode).toBe(0);
    expect(stderr.join("")).toMatch(/SIGINT received/);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  it("a CI gate judged without the pending turn reports insufficient data", async () => {
    const { dir, run } = await interruptedRun(["--fail-on-break"]);
    process.emit("SIGTERM");
    await withTimeout(run, 5_000, "kvdiff to finish after the signal");
    expect(process.exitCode).toBe(3);
    expect(readdirSync(dir).filter((f) => f.startsWith("ui-token"))).toEqual([]);
  });
});
