import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { accessTokenFilePath, main } from "../src/cli.js";

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  process.exitCode = undefined;
});
const home = () => {
  const d = mkdtempSync(join(tmpdir(), "kvdiff-n2-"));
  dirs.push(d);
  return d;
};

/** A free port on 127.0.0.2, or null when that address cannot be bound here. */
async function portOnSecondLoopback(): Promise<number | null> {
  return new Promise((r) => {
    const s = createServer();
    s.once("error", () => r(null));
    s.listen(0, "127.0.0.2", () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => r(p));
    });
  });
}

async function startServe(dir: string, host: string, port: number) {
  let release!: () => void;
  const shutdown = new Promise<void>((r) => (release = r));
  let ready!: () => void;
  const started = new Promise<void>((r) => (ready = r));
  const lines: string[] = [];
  const run = main(["serve", "--host", host, "--port", String(port), "--db", ":memory:"], { ...process.env, KVDIFF_HOME: dir }, {
    log: (msg) => {
      lines.push(msg);
      if (msg.includes("Waterfall UI")) ready();
    },
    untilShutdown: () => shutdown,
    isInteractive: () => false,
  });
  await Promise.race([started, run]);
  return {
    lines,
    stop: async () => {
      release();
      await run;
    },
  };
}

describe("N2: the token file is specific to the listener, not only its port", () => {
  it("keeps the original name for 127.0.0.1 and gives every other host its own name", () => {
    const env = { KVDIFF_HOME: "/h" };
    expect(accessTokenFilePath(env, 4318)).toBe(join(resolve("/h"), "ui-token-4318"));
    expect(accessTokenFilePath(env, 4318, "127.0.0.1")).toBe(join(resolve("/h"), "ui-token-4318"));
    expect(accessTokenFilePath(env, 4318, "127.0.0.2")).toBe(join(resolve("/h"), "ui-token-127.0.0.2-4318"));
    const v6 = accessTokenFilePath(env, 4318, "::1");
    expect(v6).toMatch(/ui-token-__1-[0-9a-f]{8}-4318$/);
    expect(accessTokenFilePath(env, 4318, "[::1]")).toBe(v6);
    expect(new Set(["0.0.0.0", "::", "::1", "localhost", "127.0.0.2"].map((h) => accessTokenFilePath(env, 4318, h))).size).toBe(5);
  });

  it("two listeners sharing a port on different addresses keep separate files; each removes only its own", async () => {
    const port = await portOnSecondLoopback();
    if (port === null) return; // no second loopback address on this machine
    const dir = home();
    const b = await startServe(dir, "127.0.0.2", port);
    let a: Awaited<ReturnType<typeof startServe>>;
    try {
      a = await startServe(dir, "127.0.0.1", port);
    } catch {
      await b.stop();
      return; // this OS does not allow the second bind on the same port
    }
    const fileA = accessTokenFilePath({ KVDIFF_HOME: dir }, port, "127.0.0.1");
    const fileB = accessTokenFilePath({ KVDIFF_HOME: dir }, port, "127.0.0.2");
    expect(fileA).not.toBe(fileB);
    const tokA = readFileSync(fileA, "utf8").trim();
    const tokB = readFileSync(fileB, "utf8").trim();
    expect(tokA).not.toBe(tokB);
    expect(b.lines.join("\n")).toContain(fileB);
    await a.stop();
    expect(existsSync(fileA)).toBe(false);
    expect(readFileSync(fileB, "utf8").trim()).toBe(tokB);
    await b.stop();
    expect(readdirSync(dir).filter((f) => f.startsWith("ui-token"))).toEqual([]);
  });

  it("the built CLI with stdout redirected to a file prints the listener's token file, never the token", async () => {
    const port = await portOnSecondLoopback();
    if (port === null) return;
    const dir = home();
    const out = join(dir, "serve.log");
    const fd = openSync(out, "w");
    const child = spawn(process.execPath, [resolve("dist", "cli.js"), "serve", "--host", "127.0.0.2", "--port", String(port), "--db", ":memory:"], {
      env: { ...process.env, KVDIFF_HOME: dir },
      stdio: ["ignore", fd, fd],
    });
    children.push(child);
    closeSync(fd);
    const file = accessTokenFilePath({ KVDIFF_HOME: dir }, port, "127.0.0.2");
    const deadline = Date.now() + 15_000;
    while (!(existsSync(file) && readFileSync(out, "utf8").includes("Waterfall UI")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const log = readFileSync(out, "utf8");
    const token = readFileSync(file, "utf8").trim();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(log).toContain(file);
    expect(log).not.toContain(token);
    expect(log).not.toMatch(/\?token=[A-Za-z0-9_-]{20,}/);
  }, 30_000);
});
