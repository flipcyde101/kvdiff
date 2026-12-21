import { afterEach, describe, expect, it, vi } from "vitest";
import type http from "node:http";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import { closeServer, deferred, readBody, startMockUpstream, waitFor } from "./helpers/http.js";

const usage = { input_tokens: 4000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3 };
const frame = (obj: Record<string, unknown>) => `event: ${String(obj.type)}\ndata: ${JSON.stringify(obj)}\n\n`;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

type Handler = (body: Record<string, unknown>, res: http.ServerResponse) => Promise<void>;

async function setup(handler: Handler) {
  const seen: Array<Record<string, unknown>> = [];
  const upstream = await startMockUpstream(async (req, res) => {
    const body = JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>;
    seen.push(body);
    await handler(body, res);
  });
  cleanups.push(() => closeServer(upstream.server));
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  const proxy = await createProxyServer({ store, port: 0, heal: false, healTimestamps: true, defaultSessionId: "s-A", upstreamOpenAi: upstream.url });
  cleanups.push(() => proxy.close({ drainTimeoutMs: 6000 }));
  const post = (session: string, body: Record<string, unknown>) =>
    fetch(`${proxy.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-kvdiff-session": session },
      body: JSON.stringify({ model: "gpt-5", ...body }),
    }).then((r) => r.text());
  return { seen, post, stderr, proxy };
}

describe("M6: a continuation waits for its own parent, scoped by session", () => {
  it("the same response ID in another session never stands in for the parent", async () => {
    const releaseA = deferred();
    const releaseB = deferred();
    const { seen, post } = await setup(async (body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (body.input === "A1" || body.input === "B1") {
        // Both contexts produce the same ID; each stream stays open until released.
        res.write(frame({ type: "response.created", response: { id: "resp_dup", status: "in_progress" } }));
        await (body.input === "A1" ? releaseA : releaseB).promise;
        res.end(frame({ type: "response.completed", response: { id: "resp_dup", status: "completed", usage } }));
        return;
      }
      res.end(frame({ type: "response.completed", response: { id: "resp_next", status: "completed", usage } }));
    });
    const a1 = post("s-A", { input: "A1", stream: true, instructions: "Current time: 09:00" });
    await waitFor(() => seen.length === 1, 3000, "A1 upstream");
    const b1 = post("s-B", { input: "B1", stream: true, instructions: "Current time: 11:00" });
    await waitFor(() => seen.length === 2, 3000, "B1 upstream");
    // B1 (another session, same ID, registered last) finishes first; A1, the real parent, later.
    setTimeout(() => releaseB.resolve(), 100);
    setTimeout(() => releaseA.resolve(), 400);
    await post("s-A", { input: "A2", stream: true, previous_response_id: "resp_dup", instructions: "Current time: 09:05" });
    const a2 = seen.find((b) => b.input === "A2")!;
    expect(a2.instructions).toBe("Current time: 09:00");
    await Promise.all([a1, b1]);
  }, 10_000);
});

describe("A08: the parent-wait message follows the baseline actually used", () => {
  it("an unrelated open stream does not hold the wait once the parent is stored", async () => {
    const releaseU = deferred();
    const { seen, post, stderr } = await setup(async (body, res) => {
      if (body.input === "U") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(frame({ type: "response.created", response: { id: "resp_u", status: "in_progress" } }));
        await releaseU.promise;
        res.end(frame({ type: "response.completed", response: { id: "resp_u", status: "completed", usage } }));
        return;
      }
      if (body.input === "P") {
        // Buffered: its ID is known only once the body has been read.
        await new Promise((r) => setTimeout(r, 200));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "resp_p", object: "response", status: "completed", usage }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "resp_c", object: "response", status: "completed", usage }));
    });
    const u = post("s-A", { input: "U", stream: true, instructions: "unrelated" });
    await waitFor(() => seen.length === 1, 3000, "U upstream");
    const p = post("s-A", { input: "P", instructions: "Current time: 09:00" });
    await waitFor(() => seen.length === 2, 3000, "P upstream");
    const started = Date.now();
    await post("s-A", { input: "C", previous_response_id: "resp_p", instructions: "Current time: 09:05" });
    const c = seen.find((b) => b.input === "C")!;
    expect(c.instructions).toBe("Current time: 09:00");
    expect(Date.now() - started).toBeLessThan(900);
    expect(stderr.join("")).not.toMatch(/timestamps are not pinned/);
    releaseU.resolve();
    await Promise.all([u, p]);
  }, 10_000);
});
