import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import type { TurnRecord } from "../src/types.js";
import { closeServer, readBody, startMockUpstream, waitFor } from "./helpers/http.js";

const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
const usage = { prompt_tokens: 100, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 0 } };

// M3 (proxy): the accumulator only knows how many choices to wait for when the proxy tells it.
describe("M3: an n>1 chat/completions stream is complete only when every requested choice finished", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function record(n: number | undefined, frames: string[], route = "/v1/chat/completions"): Promise<TurnRecord> {
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(frames.join(""));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-n",
      upstreamOpenAi: upstream.url,
      onTurnRecorded: (t) => recorded.push(t),
    });
    cleanups.push(() => proxy.close());
    const body: Record<string, unknown> = {
      model: "gpt-4o",
      stream: true,
      messages: [{ role: "user", content: "two answers please" }],
    };
    if (n !== undefined) body.n = n;
    const r = await fetch(`${proxy.url}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(r.status).toBe(200);
    await r.text();
    await waitFor(() => recorded.length === 1, 3000, "the turn");
    return recorded[0];
  }

  const chunk = (index: number, finish: string | null) =>
    frame({ choices: [{ index, delta: finish ? {} : { content: `c${index}` }, finish_reason: finish }] });

  it("n=2 with only choice 0 finished and no [DONE] is unterminated", async () => {
    const turn = await record(2, [chunk(0, null), chunk(1, null), chunk(0, "stop"), frame({ choices: [], usage })]);
    expect(turn.generationStatus).toBe("unterminated");
  });

  it("n=2 with both choices finished is complete", async () => {
    const turn = await record(2, [chunk(0, null), chunk(1, null), chunk(0, "stop"), chunk(1, "stop"), frame({ choices: [], usage })]);
    expect(turn.generationStatus).toBe("complete");
  });

  it("n=2 where only choice 0 ever appeared and finished is unterminated", async () => {
    const turn = await record(2, [chunk(0, null), chunk(0, "stop")]);
    expect(turn.generationStatus).toBe("unterminated");
  });

  it("without n, one finished choice is complete (unchanged)", async () => {
    const turn = await record(undefined, [chunk(0, null), chunk(0, "stop")]);
    expect(turn.generationStatus).toBe("complete");
  });

  it("[DONE] does not complete an n=2 stream that produced one choice (fourth review)", async () => {
    const turn = await record(2, [chunk(0, null), chunk(0, "stop"), "data: [DONE]\n\n"]);
    expect(turn.generationStatus).toBe("unterminated");
  });

  it("[DONE] terminates an n=2 stream once both choices appeared", async () => {
    const turn = await record(2, [chunk(0, null), chunk(1, null), chunk(0, "stop"), "data: [DONE]\n\n"]);
    expect(turn.generationStatus).toBe("complete");
  });

  it("legacy /v1/completions with n=2 waits for both choices too", async () => {
    const text = (index: number, finish: string | null) => frame({ choices: [{ index, text: "x", finish_reason: finish }] });
    const turn = await record(2, [text(0, null), text(0, "stop")], "/v1/completions");
    expect(turn.generationStatus).toBe("unterminated");
  });
});
