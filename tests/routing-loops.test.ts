import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { createProxyServer, findSelfTargetUpstream, type SelfTargetProbe } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import { main, parseArgs } from "../src/cli.js";

const PORT = 4318;
const fakeProbe = (over: Partial<SelfTargetProbe> = {}): SelfTargetProbe => ({
  lookup: async () => [],
  interfaceAddresses: () => [
    { address: "127.0.0.1", family: "IPv4" },
    { address: "::1", family: "IPv6" },
    { address: "10.1.2.3", family: "IPv4" },
    { address: "fd00::7", family: "IPv6" },
  ],
  hostname: () => "BuildBox",
  ...over,
});
const up = (url: string) => [{ label: "openai", url }];

// M1: a listener must refuse an upstream that leads back to itself, including through a wildcard
// bind, this machine's own interface addresses or host name, and host aliases.
describe("M1: self-target detection", () => {
  it("wildcard 0.0.0.0 refuses this machine's IPv4 interface addresses and host name on the listener port", async () => {
    const probe = fakeProbe();
    expect(await findSelfTargetUpstream(up(`http://10.1.2.3:${PORT}/v1`), ["0.0.0.0"], PORT, probe)).not.toBeNull();
    expect(await findSelfTargetUpstream(up(`http://buildbox:${PORT}`), ["0.0.0.0"], PORT, probe)).not.toBeNull();
    expect(await findSelfTargetUpstream(up(`http://127.0.0.5:${PORT}`), ["0.0.0.0"], PORT, probe)).not.toBeNull();
    // Another port, or an address that is not this machine's, is a real upstream.
    expect(await findSelfTargetUpstream(up(`http://10.1.2.3:${PORT + 1}`), ["0.0.0.0"], PORT, probe)).toBeNull();
    expect(await findSelfTargetUpstream(up(`http://10.9.9.9:${PORT}`), ["0.0.0.0"], PORT, probe)).toBeNull();
    // 0.0.0.0 does not accept IPv6; :: is dual-stack.
    expect(await findSelfTargetUpstream(up(`http://[fd00::7]:${PORT}`), ["0.0.0.0"], PORT, probe)).toBeNull();
    expect(await findSelfTargetUpstream(up(`http://[fd00::7]:${PORT}`), ["::"], PORT, probe)).not.toBeNull();
    expect(await findSelfTargetUpstream(up(`http://10.1.2.3:${PORT}`), ["::"], PORT, probe)).not.toBeNull();
  });

  it("a specific-address listener does not claim the machine's other addresses", async () => {
    const probe = fakeProbe();
    expect(await findSelfTargetUpstream(up(`http://10.1.2.3:${PORT}`), ["127.0.0.1"], PORT, probe)).toBeNull();
    expect(await findSelfTargetUpstream(up(`http://10.1.2.3:${PORT}`), ["10.1.2.3"], PORT, probe)).not.toBeNull();
  });

  it("resolves host aliases before comparing", async () => {
    const lookup = vi.fn(async (name: string) => (name === "gw.internal" ? ["10.1.2.3"] : name === "loop.test" ? ["127.0.0.1"] : ["93.184.216.34"]));
    const probe = fakeProbe({ lookup });
    expect(await findSelfTargetUpstream(up(`http://gw.internal:${PORT}`), ["0.0.0.0"], PORT, probe)).not.toBeNull();
    expect(await findSelfTargetUpstream(up(`http://loop.test:${PORT}`), ["127.0.0.1"], PORT, probe)).not.toBeNull();
    expect(await findSelfTargetUpstream(up(`http://example.test:${PORT}`), ["0.0.0.0"], PORT, probe)).toBeNull();
    // No DNS for an upstream on another port: it cannot be this listener.
    lookup.mockClear();
    expect(await findSelfTargetUpstream(up("https://api.openai.com/v1"), ["0.0.0.0"], PORT, probe)).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe("M1: an upstream whose name did not resolve at startup is verified before first use", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it("findSelfTargetUpstream reports a failed lookup as unresolved instead of safe", async () => {
    const unresolved: Array<{ label: string; url: string }> = [];
    const probe = fakeProbe({ lookup: async () => null });
    expect(await findSelfTargetUpstream(up(`http://gw.internal:${PORT}`), ["0.0.0.0"], PORT, probe, unresolved)).toBeNull();
    expect(unresolved).toEqual([{ label: "openai", url: `http://gw.internal:${PORT}` }]);
  });

  async function start(answers: Array<string[] | null>) {
    const port = await freePort();
    let calls = 0;
    const lookup = vi.fn(async () => answers[Math.min(calls++, answers.length - 1)]);
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const proxy = await createProxyServer({
      store,
      port,
      heal: false,
      defaultSessionId: "s-m1",
      upstreamOpenAi: `http://gw.internal:${port}/v1?api-key=sk-secret`,
      selfTargetProbe: { lookup },
    });
    cleanups.push(() => proxy.close());
    const send = async () => {
      const r = await fetch(`${proxy.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"model":"gpt-5","messages":[]}',
      });
      return { status: r.status, body: (await r.json()) as { error: string; message: string } };
    };
    return { proxy, lookup, send, stderr };
  }

  it("refuses with a clear error when the name later resolves to this listener", async () => {
    const { send, lookup, stderr } = await start([null, ["127.0.0.1"]]);
    expect(stderr.join("")).toMatch(/could not resolve openai upstream http:\/\/gw\.internal:\d+ at startup/);
    const first = await send();
    expect(first.status).toBe(508);
    expect(first.body.error).toBe("kvdiff_self_target");
    expect(first.body.message).toMatch(/Refusing self-target openai upstream/);
    expect(first.body.message).not.toContain("sk-secret");
    expect((await send()).status).toBe(508);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("refuses unverified traffic while the name still does not resolve, and retries the check each time", async () => {
    const { send, lookup } = await start([null]);
    const res = await send();
    expect(res.status).toBe(502);
    expect(res.body.error).toBe("kvdiff_upstream_unverified");
    expect(res.body.message).toMatch(/could not resolve openai upstream/);
    await send();
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("forwards once the name resolves to another machine, without repeating the first-use check", async () => {
    // Startup: unresolved; first use: another machine; at connect (M1 guarded lookup): no answer,
    // so the forward fails as an upstream error, not a refusal, and nothing leaves this machine.
    const { send, lookup } = await start([null, ["93.184.216.34"], null]);
    const res = await send();
    expect(res.body.error).toBe("kvdiff_upstream_error");
    await send();
    // 1 startup + 1 first-use check + 1 connect-time resolution per request.
    expect(lookup).toHaveBeenCalledTimes(4);
  });
});

function lanIpv4(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const iface of list ?? []) if (iface.family === "IPv4" && !iface.internal) return iface.address;
  }
  return undefined;
}

async function freePort(): Promise<number> {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe("M1: self-target and occupied ports through the real serve and wrap configuration", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  function home() {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-loop-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }
  /** Runs kvdiff with its own --db placed before any `--` wrapper separator, so it is kvdiff's option. */
  const run = (argv: string[], env: NodeJS.ProcessEnv, dir: string) => {
    const dbPath = join(dir, "kv.db");
    const sep = argv.indexOf("--");
    const args = sep >= 0 ? [...argv.slice(0, sep), "--db", dbPath, ...argv.slice(sep)] : [...argv, "--db", dbPath];
    const fullEnv = { ...process.env, KVDIFF_HOME: dir, ANTHROPIC_BASE_URL: "", OPENAI_BASE_URL: "", OPENAI_API_BASE: "", ...env };
    const parsed = parseArgs(args, fullEnv);
    expect(parsed.dbPath).toBe(dbPath);
    if (sep >= 0) expect(parsed.wrappedCommand).not.toContain(dbPath);
    return main(args, fullEnv, { log: () => {}, untilShutdown: async () => {} });
  };

  const lan = lanIpv4();

  it.skipIf(!lan)("serve on 0.0.0.0 refuses an upstream at this machine's LAN address, naming only label and origin", async () => {
    const dir = home();
    const port = await freePort();
    const err = await run(
      ["serve", "--host", "0.0.0.0", "--port", String(port), "--upstream-openai", `http://${lan}:${port}/v1?api-key=sk-secret`],
      {},
      dir
    ).then(
      () => null,
      (e: Error) => e
    );
    expect(err?.message).toMatch(/^Refusing self-target openai upstream http:\/\//);
    expect(err!.message).toContain(`http://${lan}:${port}`);
    expect(err!.message).not.toContain("sk-secret");
    expect(err!.message).not.toContain("/v1");
  });

  it("serve on 0.0.0.0 refuses an upstream named by this machine's host name", async () => {
    const dir = home();
    const port = await freePort();
    await expect(
      run(["serve", "--host", "0.0.0.0", "--port", String(port), "--upstream-anthropic", `http://${hostname()}:${port}`], {}, dir)
    ).rejects.toThrow(/Refusing self-target anthropic upstream/);
  });

  it.skipIf(!lan)("wrap mode refuses an inherited OPENAI_BASE_URL that points back at the wildcard listener", async () => {
    const dir = home();
    const port = await freePort();
    await expect(
      run(["--host", "0.0.0.0", "--port", String(port), "--", process.execPath, "-e", ""], { OPENAI_BASE_URL: `http://${lan}:${port}/v1` }, dir)
    ).rejects.toThrow(/Refusing self-target openai upstream/);
  });

  it("wrap mode refuses an inherited ANTHROPIC_BASE_URL alias of the loopback listener", async () => {
    const dir = home();
    const port = await freePort();
    await expect(
      run(["--port", String(port), "--", process.execPath, "-e", ""], { ANTHROPIC_BASE_URL: `http://localhost:${port}` }, dir)
    ).rejects.toThrow(/Refusing self-target anthropic upstream http:\/\/localhost:/);
  });

  it("an occupied port is reported as in use, also when the upstream is the app holding that port", async () => {
    const blocker = http.createServer((_req, res) => res.end());
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => blocker.close(() => r())));
    const port = (blocker.address() as { port: number }).port;
    const dir = home();
    await expect(run(["serve", "--port", String(port)], {}, dir)).rejects.toThrow(`Port ${port} is already in use`);
    await expect(
      run(["serve", "--port", String(port), "--upstream-openai", `http://127.0.0.1:${port}`], {}, dir)
    ).rejects.toThrow(`Port ${port} is already in use`);
    await expect(run(["--port", String(port), "--", process.execPath, "-e", ""], {}, dir)).rejects.toThrow(
      `Port ${port} is already in use`
    );
  });
});
