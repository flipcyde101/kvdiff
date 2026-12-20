import { afterEach, describe, expect, it, vi } from "vitest";
import type http from "node:http";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import type { TurnRecord } from "../src/types.js";
import { closeServer, deferred, readBody, startMockUpstream, waitFor } from "./helpers/http.js";

/*
 * M6 / B03 (round 4): a continuation waits only for pending recordings that could still be its
 * parent: same session, same provider, and no different response ID already revealed. Waiters
 * are notified when an identity becomes known, with one registration per waiting continuation.
 */
const usage = { input_tokens: 4000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3 };
const frame = (obj: Record<string, unknown>) => `event: ${String(obj.type)}\ndata: ${JSON.stringify(obj)}\n\n`;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

type Handler = (url: string, body: Record<string, unknown>, res: http.ServerResponse) => Promise<void>;

async function setup(handler: Handler) {
  const seen: Array<{ at: number; body: Record<string, unknown> }> = [];
  const upstream = await startMockUpstream(async (req, res) => {
    const body = JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>;
    seen.push({ at: Date.now(), body });
    await handler(req.url ?? "", body, res);
  });
  cleanups.push(() => closeServer(upstream.server));
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  const recorded: Array<{ at: number; turn: TurnRecord }> = [];
  const proxy = await createProxyServer({
    store,
    port: 0,
    heal: false,
    healTimestamps: true,
    defaultSessionId: "s-A",
    upstreamOpenAi: upstream.url,
    upstreamAnthropic: upstream.url,
    onTurnRecorded: (turn) => recorded.push({ at: Date.now(), turn }),
  });
  cleanups.push(() => proxy.close({ drainTimeoutMs: 8000 }));
  const post = (path: string, body: Record<string, unknown>) =>
    fetch(`${proxy.url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-kvdiff-session": "s-A",
        ...(path.startsWith("/v1/messages") ? { "x-api-key": "t", "anthropic-version": "2023-06-01" } : {}),
      },
      body: JSON.stringify(body),
    }).then((r) => r.text());
  return { seen, post, stderr, recorded };
}

const responses = (res: http.ServerResponse, id: string) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id, object: "response", status: "completed", usage }));
};

describe("M6: impossible parents are never awaited", () => {
  it("an open stream of another provider does not delay a Responses continuation", async () => {
    const release = deferred();
    cleanups.push(() => release.resolve());
    const { seen, post, stderr, recorded } = await setup(async (url, body, res) => {
      if (url.startsWith("/v1/messages")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(frame({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", usage: { input_tokens: 10, output_tokens: 0 } } }));
        await release.promise;
        res.end(frame({ type: "message_stop" }));
        return;
      }
      responses(res, "resp_next");
    });
    const open = post("/v1/messages", { model: "claude-sonnet-4-5", max_tokens: 5, stream: true, messages: [{ role: "user", content: "hi" }] });
    await waitFor(() => seen.length === 1, 3000, "anthropic upstream");
    const started = Date.now();
    await post("/v1/responses", { model: "gpt-5", input: "C", previous_response_id: "resp_outside", instructions: "Current time: 09:05" });
    expect(Date.now() - started).toBeLessThan(700);
    await waitFor(() => recorded.length === 1, 1500, "continuation recorded");
    expect(recorded[0].turn.provider).toBe("openai");
    expect(stderr.join("")).not.toMatch(/timestamps are not pinned|recorded without its parent/);
    release.resolve();
    await open;
  }, 10_000);

  it("an open stream that already revealed a different response ID does not delay it", async () => {
    const release = deferred();
    cleanups.push(() => release.resolve());
    const { seen, post, recorded } = await setup(async (_url, body, res) => {
      if (body.input === "U") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(frame({ type: "response.created", response: { id: "resp_other", status: "in_progress" } }));
        await release.promise;
        res.end(frame({ type: "response.completed", response: { id: "resp_other", status: "completed", usage } }));
        return;
      }
      responses(res, "resp_next");
    });
    const open = post("/v1/responses", { model: "gpt-5", input: "U", stream: true });
    await waitFor(() => seen.length === 1, 3000, "U upstream");
    // Let the proxy read the response.created frame.
    await new Promise((r) => setTimeout(r, 150));
    const started = Date.now();
    await post("/v1/responses", { model: "gpt-5", input: "C", previous_response_id: "resp_outside", instructions: "Current time: 09:05" });
    expect(Date.now() - started).toBeLessThan(700);
    await waitFor(() => recorded.length === 1, 1500, "continuation recorded");
    release.resolve();
    await open;
  }, 10_000);
});

describe("B03: many staggered candidates, parent last", () => {
  it("the continuation pins against its parent once it is stored", async () => {
    const n = 25;
    const { seen, post } = await setup(async (_url, body, res) => {
      const input = String(body.input);
      if (input.startsWith("B")) {
        const i = Number(input.slice(1));
        await new Promise((r) => setTimeout(r, 40 + i * 15));
        responses(res, i === n - 1 ? "resp_parent" : `resp_${i}`);
        return;
      }
      responses(res, "resp_c");
    });
    const all: Array<Promise<string>> = [];
    for (let i = 0; i < n; i++) {
      all.push(post("/v1/responses", { model: "gpt-5", input: `B${i}`, instructions: i === n - 1 ? "Current time: 09:00" : `rule ${i}` }));
    }
    await waitFor(() => seen.length === n, 3000, "buffered upstreams");
    await post("/v1/responses", { model: "gpt-5", input: "C", previous_response_id: "resp_parent", instructions: "Current time: 09:05" });
    const c = seen.find((s) => s.body.input === "C")!;
    expect(c.body.instructions).toBe("Current time: 09:00");
    await Promise.all(all);
  }, 15_000);
});
