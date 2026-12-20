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
 *
 * 7T01 (round 7): the test used two fixed sleeps (50 ms for the parent's ID to be read, 300 ms for
 * the children to start waiting) and asserted neither. Released early, the children found a
 * stored parent, inspected nothing and the upper bound still passed. It now waits on the proxy's
 * own counters: the parent's ID is in the index, then all n children are blocked on it, and only
 * then is the parent released.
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

    parentWaitStats.revealedIds = 0;
    const parent = post({ input: "P", instructions: "Current time: 09:00", stream: true });
    let children: Array<Promise<string>> = [];
    try {
      await waitFor(() => seen.length === 1, 3000, "parent upstream");
      await waitFor(() => parentWaitStats.revealedIds === 1, 3000, "the parent's response ID in the index");
      expect(parentWaitStats.waiting).toBe(0);
      parentWaitStats.candidateChecks = 0;
      children = Array.from({ length: n }, (_, i) => post({ input: `C${i}`, previous_response_id: "resp_parent", instructions: "Current time: 09:05" }));
      // Every child is blocked on the pending parent at the same time. (A child waits at most one
      // second before it is forwarded unpinned; it would then leave this count, and fail below.)
      await waitFor(() => parentWaitStats.waiting === n, 5000, `all ${n} continuations waiting for the parent`);
      expect(seen.length).toBe(1); // none was forwarded: each waits for its baseline
    } finally {
      releaseParent.resolve();
    }
    await parent;
    await Promise.all(children);
    await waitFor(() => recorded.length === n + 1, 8000, "every turn recorded");
    expect(parentWaitStats.waiting).toBe(0);
    for (const s of seen.slice(1)) expect(s.instructions).toBe("Current time: 09:00");
    // Each wait looked the parent up in the index (one inspection) and saw it settle (one more).
    expect(parentWaitStats.candidateChecks).toBeGreaterThanOrEqual(2 * n);
    // Quadratic collection would be about n^2/2 = 5,000 inspections here.
    expect(parentWaitStats.candidateChecks).toBeLessThanOrEqual(6 * n);
  }, 20_000);
});
