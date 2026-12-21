import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { parseArgs } from "../src/cli.js";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";

/*
 * Neon R07: `--host "[::1]"` is documented, but the brackets reached server.listen, which hands a
 * name it does not read as an address to getaddrinfo (ENOTFOUND on Linux and macOS; Windows
 * tolerates it). parseHostOption also took brackets around a name or an IPv4 address, and any
 * characters after an IPv6 zone's "%".
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("R07: --host brackets and zones", () => {
  it.each(["[localhost]", "[127.0.0.1]", "[build-box.local]", "::1%", "[::1%]", "::1%foo:8080?x=1#y", "fe80::1%eth0/64", "[::1", "::1]", "[[::1]]"])(
    "refuses %s",
    (host) => {
      expect(() => parseArgs(["serve", "--host", host])).toThrow(/--host/);
    }
  );

  // Neon round 3 S11: a zone is refused now (no URL can carry it); see r9-s11-host-zone.test.ts.
  it.each(["[::1]", "[::]", "::1", "fe80::1"])("keeps %s", (host) => {
    expect(parseArgs(["serve", "--host", host]).host).toBe(host);
  });

  it("listens on the address inside the brackets", async () => {
    const listen = vi.spyOn(http.Server.prototype, "listen");
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s-r07", host: "[::1]" });
    cleanups.push(() => proxy.close());
    expect(listen.mock.calls[0]?.[1]).toBe("::1");
    expect(proxy.url).toMatch(/^http:\/\/\[::1\]:\d+$/);
  });
});
