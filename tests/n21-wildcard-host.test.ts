import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import { main, parseArgs } from "../src/cli.js";

/**
 * N21: a wildcard bind address (0.0.0.0, ::) is where kvdiff listens, not an address a client can
 * connect to (Windows refuses it outright). The URL handed to the wrapped command and printed for
 * clients must be the loopback address of the same listener. An empty --host is refused.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
  process.exitCode = undefined;
});

async function start(host?: string) {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  const proxy = await createProxyServer({ store, port: 0, host, heal: false, defaultSessionId: "s" });
  cleanups.push(() => proxy.close({ drainTimeoutMs: 0 }));
  return proxy;
}

describe("N21: the client URL of a listener", () => {
  it("is the listener's own address for a specific host", async () => {
    const proxy = await start();
    expect(proxy.url).toBe(`http://127.0.0.1:${proxy.port}`);
    expect(proxy.clientUrl).toBe(proxy.url);
  });

  it("is IPv4 loopback for 0.0.0.0, and reaches the listener", async () => {
    const proxy = await start("0.0.0.0");
    expect(proxy.url).toBe(`http://0.0.0.0:${proxy.port}`);
    expect(proxy.clientUrl).toBe(`http://127.0.0.1:${proxy.port}`);
    expect(proxy.uiUrl.startsWith(`${proxy.clientUrl}/?token=`)).toBe(true);
    const res = await fetch(`${proxy.clientUrl}/__kvdiff/api/sessions`, { headers: { authorization: `Bearer ${proxy.accessToken}` } });
    expect(res.status).toBe(200);
  });

  it("is IPv6 loopback for ::, and reaches the listener", async () => {
    let proxy: Awaited<ReturnType<typeof start>>;
    try {
      proxy = await start("::");
    } catch {
      return; // no IPv6 on this machine: nothing to check
    }
    expect(proxy.url).toBe(`http://[::]:${proxy.port}`);
    expect(proxy.clientUrl).toBe(`http://[::1]:${proxy.port}`);
    expect(proxy.uiUrl.startsWith(`${proxy.clientUrl}/?token=`)).toBe(true);
    const res = await fetch(`${proxy.clientUrl}/__kvdiff/api/sessions`, { headers: { authorization: `Bearer ${proxy.accessToken}` } });
    expect(res.status).toBe(200);
  });
});

describe("N21: wrap mode and serve hand out the client URL", () => {
  it("the wrapped command gets loopback base URLs when kvdiff listens on 0.0.0.0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-n21-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const out = join(dir, "env.json");
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
    const child =
      "require('fs').writeFileSync(process.argv[1], JSON.stringify({a:process.env.ANTHROPIC_BASE_URL,o:process.env.OPENAI_BASE_URL,g:process.env.GOOGLE_GEMINI_BASE_URL}))";
    await main(["--host", "0.0.0.0", "--db", join(dir, "k.db"), "--", process.execPath, "-e", child, out], { ...process.env, KVDIFF_HOME: dir }, {
      isInteractive: () => false,
    });
    expect(process.exitCode).toBe(0);
    const env = JSON.parse(readFileSync(out, "utf8")) as { a: string; o: string; g: string };
    expect(env.a).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.o).toBe(`${env.a}/v1`);
    expect(env.g).toBe(env.a);
    expect(stderr.join("")).toMatch(/via http:\/\/127\.0\.0\.1:\d+ /);
    expect(JSON.stringify(env)).not.toContain("0.0.0.0");
  });

  it("serve tells clients the loopback address and says where it listens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-n21-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const lines: string[] = [];
    await main(["serve", "--host", "0.0.0.0", "--port", "0", "--db", join(dir, "k.db")], { KVDIFF_HOME: dir }, {
      log: (line) => lines.push(line),
      untilShutdown: async () => {},
      isInteractive: () => false,
    });
    const text = lines.join("\n");
    expect(text).toMatch(/Listening on http:\/\/0\.0\.0\.0:\d+ /);
    expect(text).toMatch(/ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:\d+ /);
    expect(text).toMatch(/OPENAI_BASE_URL=http:\/\/127\.0\.0\.1:\d+\/v1 /);
    expect(text).not.toMatch(/_BASE_URL=http:\/\/0\.0\.0\.0/);
  });
});

describe("N21: --host needs a value that is an address", () => {
  it("refuses an empty or blank host", () => {
    expect(() => parseArgs(["serve", "--host", ""])).toThrow(/--host/);
    expect(() => parseArgs(["serve", "--host", "   "])).toThrow(/--host/);
    expect(() => parseArgs(["--host", "", "--", "claude"])).toThrow(/--host/);
  });

  it("refuses a host that is not a host name or address", () => {
    expect(() => parseArgs(["serve", "--host", "http://127.0.0.1"])).toThrow(/--host/);
    expect(() => parseArgs(["serve", "--host", "127.0.0.1:4318"])).toThrow(/--host/);
    expect(() => parseArgs(["serve", "--host", "local host"])).toThrow(/--host/);
    expect(() => parseArgs(["serve", "--host", "a/b"])).toThrow(/--host/);
  });

  it("keeps the addresses that worked", () => {
    // A zoned address (fe80::1%eth0) never worked: every request was refused (Neon round 3 S11).
    for (const host of ["127.0.0.1", "0.0.0.0", "localhost", "::", "::1", "[::1]", "build-box.local", "192.168.1.20", "fe80::1"]) {
      expect(parseArgs(["serve", "--host", host]).host).toBe(host);
    }
  });
});
