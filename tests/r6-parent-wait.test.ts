import { afterEach, describe, expect, it, vi } from "vitest";
import type http from "node:http";
import { createProxyServer, parentWaitStats } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import type { TurnRecord } from "../src/types.js";
import { closeServer, deferred, readBody, startMockUpstream, waitFor } from "./helpers/http.js";

/*
 * 6A06 (round 6): a continuation whose parent has already revealed its response ID looks it up in
 * the response-ID index first and waits for that recording only. The earlier continuations that
 * have not revealed an ID yet are never collected as candidates while a named parent is pending,
 * so n concurrent continuations of one parent cost linear, not quadratic, candidate work.
 */
const usage = { input_tokens: 4000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3 };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("6A06 (round 6): concurrent continuations of a known parent", () => {
  it("inspect a bounded number of candidates each", async () => {
    const n = 100;
    const releaseParent = deferred();
    cleanups.push(() => releaseParent.resolve());
    const seen: Array<Record<string, unknown>> = [];
    const upstream = await startMockUpstream(async (req, res: http.ServerResponse) => {
      const body = JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>;
      seen.push(body);
      if (body.input === "P") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_parent", status: "in_progress" } })}\n\n`);
        await releaseParent.promise;
        res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_parent", status: "completed", usage } })}\n\n`);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: `resp_${String(body.input)}`, object: "response", status: "completed", usage }));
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
      defaultSessionId: "s-6",
      upstreamOpenAi: upstream.url,
      onTurnRecorded: (turn) => recorded.push(turn),
    });
    cleanups.push(() => proxy.close({ drainTimeoutMs: 8000 }));
    const post = (body: Record<string, unknown>) =>
      fetch(`${proxy.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5", ...body }),
      }).then((r) => r.text());

    const parent = post({ input: "P", instructions: "Current time: 09:00", stream: true });
    await waitFor(() => seen.length === 1, 3000, "parent upstream");
    await new Promise((r) => setTimeout(r, 50)); // the parent's response.created has been read
    parentWaitStats.candidateChecks = 0;
    const children = Array.from({ length: n }, (_, i) => post({ input: `C${i}`, previous_response_id: "resp_parent", instructions: "Current time: 09:05" }));
    await new Promise((r) => setTimeout(r, 300));
    releaseParent.resolve();
    await parent;
    await Promise.all(children);
    await waitFor(() => recorded.length === n + 1, 8000, "every turn recorded");
    for (const s of seen.slice(1)) expect(s.instructions).toBe("Current time: 09:00");
    // Quadratic collection would be about n^2/2 = 5,000 inspections here.
    expect(parentWaitStats.candidateChecks).toBeLessThanOrEqual(6 * n);
  }, 20_000);
});
