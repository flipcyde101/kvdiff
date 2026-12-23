import { afterEach, vi } from "vitest";
import { createProxyServer } from "../../src/proxy/server.js";
import { KvStore } from "../../src/store.js";
import { useCleanups } from "./cleanup.js";
import { closeServer, readBody, startMockUpstream } from "./http.js";

/**
 * A function starting kvdiff with these flags in front of an upstream that answers every request with
 * `response`. `seen` collects the request bodies the upstream received; stderr is silenced.
 */
export function useHealProxy() {
  const cleanups = useCleanups();
  afterEach(() => {
    vi.restoreAllMocks();
  });
  return async (flags: Record<string, unknown>, response: string) => {
    const seen: Buffer[] = [];
    const upstream = await startMockUpstream(async (req, res) => {
      seen.push(await readBody(req));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(response);
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
    const proxy = await createProxyServer({
      store, port: 0, heal: false, defaultSessionId: "s", upstreamOpenAi: upstream.url, upstreamGemini: upstream.url, ...flags,
    });
    cleanups.push(() => proxy.close({ drainTimeoutMs: 500 }));
    return { proxy, store, seen };
  };
}
