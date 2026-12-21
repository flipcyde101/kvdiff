import { afterEach, describe, expect, it, vi } from "vitest";
import type http from "node:http";
import { createProxyServer, parentWaitStats } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import type { TurnRecord } from "../src/types.js";
import { closeServer, deferred, readBody, startMockUpstream, waitFor } from "./helpers/http.js";

/*
 * M6 / B03 (round 5): a Responses continuation waits only for earlier pending Responses
 * recordings (same session and provider) that could still be its parent, and builds that
 * candidate set once, updating it as identities become known and recordings settle.
 */
const usage = { input_tokens: 4000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3 };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

type Handler = (url: string, body: Record<string, unknown>, res: http.ServerResponse) => Promise<void>;

async function setup(handler: Handler) {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const upstream = await startMockUpstream(async (req, res) => {
    const body = JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>;
    seen.push({ url: req.url ?? "", body });
    await handler(req.url ?? "", body, res);
  });
  cleanups.push(() => closeServer(upstream.server));
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
  const recorded: TurnRecord[] = [];
  const proxy = await createProxyServer({
    store,
    port: 0,
    heal: false,
    healTimestamps: true,
    defaultSessionId: "s-B",
    upstreamOpenAi: upstream.url,
    onTurnRecorded: (turn) => recorded.push(turn),
  });
  cleanups.push(() => proxy.close({ drainTimeoutMs: 8000 }));
  const post = (path: string, body: Record<string, unknown>) =>
    fetch(`${proxy.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-kvdiff-session": "s-B" },
      body: JSON.stringify(body),
    }).then((r) => r.text());
  return { seen, post, recorded };
}

const responses = (res: http.ServerResponse, id: string) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id, object: "response", status: "completed", usage }));
};

describe("M6 (round 5): another operation of the same provider is never awaited", () => {
  it("a slow buffered Chat Completions request does not delay a Responses continuation", async () => {
    const release = deferred();
    cleanups.push(() => release.resolve());
    const { seen, post, recorded } = await setup(async (url, _body, res) => {
      if (url.startsWith("/v1/chat/completions")) {
        await release.promise;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "chatcmpl-1", choices: [{ index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1 } }));
        return;
      }
      responses(res, "resp_next");
    });
    const open = post("/v1/chat/completions", { model: "gpt-5", messages: [{ role: "user", content: "hi" }] });
    await waitFor(() => seen.length === 1, 3000, "chat upstream");
    const started = Date.now();
    await post("/v1/responses", { model: "gpt-5", input: "C", previous_response_id: "resp_outside", instructions: "Current time: 09:05" });
    expect(Date.now() - started).toBeLessThan(700);
    await waitFor(() => recorded.length === 1, 1500, "continuation recorded without waiting for chat");
    expect(recorded[0].endpoint).toBe("/v1/responses");
    release.resolve();
    await open;
  }, 10_000);
});

describe("B03 (round 5): candidate inspection is linear in the staggered case", () => {
  it("n earlier buffered requests settling one by one, parent last", async () => {
    const n = 120;
    const { seen, post } = await setup(async (_url, body, res) => {
      const input = String(body.input);
      if (input.startsWith("B")) {
        const i = Number(input.slice(1));
        await new Promise((r) => setTimeout(r, 30 + i * 6));
        responses(res, i === n - 1 ? "resp_parent" : `resp_${i}`);
        return;
      }
      responses(res, "resp_c");
    });
    const all: Array<Promise<string>> = [];
    for (let i = 0; i < n; i++) {
      all.push(post("/v1/responses", { model: "gpt-5", input: `B${i}`, instructions: i === n - 1 ? "Current time: 09:00" : `rule ${i}` }));
    }
    await waitFor(() => seen.length === n, 5000, "buffered upstreams");
    parentWaitStats.candidateChecks = 0;
    await post("/v1/responses", { model: "gpt-5", input: "C", previous_response_id: "resp_parent", instructions: "Current time: 09:05" });
    const c = seen.find((s) => s.body.input === "C")!;
    expect(c.body.instructions).toBe("Current time: 09:00");
    await Promise.all(all);
    // One pass to build the set (n entries), then at most a few updates per candidate; the
    // recording-time wait adds at most one more pass. Quadratic rebuilding would be ~n^2/2.
    expect(parentWaitStats.candidateChecks).toBeLessThanOrEqual(8 * n);
  }, 20_000);
});
