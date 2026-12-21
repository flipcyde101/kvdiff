import { afterEach, describe, expect, it, vi } from "vitest";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import { closeServer, readBody, startMockUpstream } from "./helpers/http.js";

/**
 * N22 (proxy side): healing looks at a request before it is forwarded. If that look fails for any
 * reason (a valid body nested deeper than a walker can follow), the request is not kvdiff's to
 * refuse: it is forwarded exactly as sent. It used to come back as HTTP 500 kvdiff_proxy_error.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

const OK_RESPONSE = JSON.stringify({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-5",
  content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 },
});

/** Valid JSON whose user content is an array nested `depth` levels deep. */
function deepRequest(depth: number): string {
  return `{"model":"claude-sonnet-4-5","max_tokens":5,"system":"Current time: 09:05","messages":[{"role":"user","content":${"[".repeat(depth)}1${"]".repeat(depth)}}]}`;
}

async function setup(flags: { heal?: boolean; healCacheKey?: boolean; healTimestamps?: boolean }) {
  const seen: Buffer[] = [];
  const upstream = await startMockUpstream(async (req, res) => {
    seen.push(await readBody(req));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(OK_RESPONSE);
  });
  cleanups.push(() => closeServer(upstream.server));
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s", upstreamAnthropic: upstream.url, ...flags });
  cleanups.push(() => proxy.close({ drainTimeoutMs: 500 }));
  const post = (body: string) =>
    fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body,
    }).then(async (r) => ({ status: r.status, text: await r.text() }));
  return { proxy, seen, post, stderr };
}

describe("N22: a request healing cannot inspect is forwarded as sent", () => {
  it.each([
    ["--heal-timestamps", { healTimestamps: true }],
    ["every heal flag", { heal: true, healCacheKey: true, healTimestamps: true }],
  ])("%s: a deeply nested valid body reaches the provider byte for byte", async (_label, flags) => {
    const { seen, post, stderr } = await setup(flags);
    const body = deepRequest(20_000);
    expect(() => JSON.parse(body)).not.toThrow();
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(res.text).toBe(OK_RESPONSE);
    expect(seen).toHaveLength(1);
    expect(seen[0].equals(Buffer.from(body, "utf8"))).toBe(true);
    // Nothing of the request is written to the log.
    expect(stderr.join("")).not.toContain("09:05");
    expect(stderr.join("")).not.toContain("[[[[");
  });

  it("an ordinary request is still healed", async () => {
    const { seen, post } = await setup({ heal: true });
    const body = '{"model":"claude-sonnet-4-5","max_tokens":5,"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"z","input_schema":{}},{"name":"a","input_schema":{}}]}';
    expect((await post(body)).status).toBe(200);
    expect(seen[0].toString("utf8")).toBe(
      '{"model":"claude-sonnet-4-5","max_tokens":5,"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"a","input_schema":{}},{"name":"z","input_schema":{}}]}'
    );
  });
});
