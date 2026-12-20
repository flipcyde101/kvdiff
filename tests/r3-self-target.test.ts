import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createProxyServer, SELF_TARGET_RECHECK_MS } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import { closeServer, readBody } from "./helpers/http.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** A mock upstream on 127.0.0.2 (another loopback address), or null where that cannot bind. */
async function upstreamOnSecondLoopback(seen: Array<{ host: string | undefined; path: string | undefined }>) {
  const server = http.createServer(async (req, res) => {
    await readBody(req);
    seen.push({ host: req.headers.host, path: req.url });
    // No keep-alive: every request opens a new connection, so each one is resolved at connect.
    // (A kept-alive socket stays on the address that was checked when it was opened.)
    res.writeHead(200, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ id: "chatcmpl-x", usage: { prompt_tokens: 10, completion_tokens: 1 } }));
  });
  const ok = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(0, "127.0.0.2", () => resolve(true));
  });
  if (!ok) return null;
  cleanups.push(() => closeServer(server));
  return { port: (server.address() as AddressInfo).port };
}

async function proxyOn(port: number, answer: () => string[] | null) {
  const lookup = vi.fn(async () => answer());
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
  let proxy: Awaited<ReturnType<typeof createProxyServer>>;
  try {
    proxy = await createProxyServer({
      store,
      port,
      heal: false,
      defaultSessionId: "s-m1",
      upstreamOpenAi: `http://gw.internal:${port}`,
      selfTargetProbe: { lookup },
    });
  } catch {
    return null; // 127.0.0.1:<port> not bindable beside 127.0.0.2:<port> on this machine
  }
  cleanups.push(() => proxy.close());
  const send = async (path = "/v1/chat/completions") => {
    const r = await fetch(`${proxy.url}${path}`, {
      method: path.endsWith("completions") ? "POST" : "GET",
      headers: { "content-type": "application/json" },
      ...(path.endsWith("completions") ? { body: '{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}' } : {}),
    });
    return { status: r.status, body: (await r.json()) as { error?: string; message?: string } };
  };
  return { proxy, lookup, send };
}

describe("M1: the connection goes to the address that was checked", () => {
  it("connects to the resolved address with the Host header kept, and refuses once DNS points back here", async () => {
    const seen: Array<{ host: string | undefined; path: string | undefined }> = [];
    const up = await upstreamOnSecondLoopback(seen);
    if (!up) return; // no second loopback address on this machine
    let answer: string[] | null = ["127.0.0.2"];
    const ctx = await proxyOn(up.port, () => answer);
    if (!ctx) return;

    const ok = await ctx.send();
    expect(ok.status).toBe(200);
    expect(seen).toEqual([{ host: `gw.internal:${up.port}`, path: "/v1/chat/completions" }]);
    // Pass-through routes are guarded the same way.
    expect((await ctx.send("/v1/models")).status).toBe(200);

    // The name now resolves to this listener: the startup check passed long ago, the connect is refused.
    answer = ["10.9.9.9", "127.0.0.1"];
    for (const path of ["/v1/chat/completions", "/v1/models"]) {
      const refused = await ctx.send(path);
      expect(refused.status, path).toBe(508);
      expect(refused.body.error).toBe("kvdiff_self_target");
      expect(refused.body.message).toMatch(/Refusing self-target openai upstream http:\/\/gw\.internal:\d+/);
    }
    expect(seen).toHaveLength(2);
    await ctx.proxy.drainRecordings(1000);
  });
});

describe("A15: a self-target refusal is retained for a bounded interval, then rechecked", () => {
  it("refuses within the interval without a lookup, and forwards after the recheck once DNS is fixed", async () => {
    const seen: Array<{ host: string | undefined; path: string | undefined }> = [];
    const up = await upstreamOnSecondLoopback(seen);
    if (!up) return;
    let answer: string[] | null = null; // unresolved at startup: checked before first use
    const ctx = await proxyOn(up.port, () => answer);
    if (!ctx) return;
    answer = ["127.0.0.1"];
    const first = await ctx.send();
    expect(first.status).toBe(508);
    expect(first.body.message).toMatch(new RegExp(`checks the name again ${SELF_TARGET_RECHECK_MS / 1000} s after this refusal`));
    const calls = ctx.lookup.mock.calls.length;

    answer = ["127.0.0.2"]; // DNS fixed
    expect((await ctx.send()).status).toBe(508); // still inside the interval: retained, no lookup
    expect(ctx.lookup.mock.calls.length).toBe(calls);

    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + SELF_TARGET_RECHECK_MS + 1);
    const after = await ctx.send();
    expect(after.status).toBe(200);
    expect(seen).toHaveLength(1);
    await ctx.proxy.drainRecordings(1000);
  });
});
