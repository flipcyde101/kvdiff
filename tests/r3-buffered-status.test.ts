import { afterEach, describe, expect, it } from "vitest";
import { createProxyServer, parseProviderBody } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import type { TurnRecord } from "../src/types.js";
import { closeServer, readBody, startMockUpstream } from "./helpers/http.js";

const status = (provider: Parameters<typeof parseProviderBody>[0], body: unknown) => {
  const out = parseProviderBody(provider, JSON.stringify(body));
  return out.kind === "readable" ? out.generationStatus : "malformed";
};

describe("M3: a buffered response is complete only with the provider's completion evidence", () => {
  it("Responses objects follow their status", () => {
    const usage = { input_tokens: 10, output_tokens: 1 };
    expect(status("openai", { id: "resp_1", object: "response", status: "completed", usage })).toBe("complete");
    // max_output_tokens: the prompt was read in full, final usage present (same policy as the stream).
    expect(status("openai", { id: "resp_1", object: "response", status: "incomplete", usage })).toBe("complete");
    expect(status("openai", { id: "resp_1", object: "response", status: "queued" })).toBe("unterminated");
    expect(status("openai", { id: "resp_1", object: "response", status: "in_progress" })).toBe("unterminated");
    expect(status("openai", { id: "resp_1", object: "response", status: "failed", error: { message: "x" } })).toBe("provider_error");
    expect(status("openai", { id: "resp_1", object: "response", status: "cancelled" })).toBe("provider_error");
  });

  it("an Anthropic message with an explicit null stop_reason is not finished", () => {
    expect(status("anthropic", { id: "msg_1", type: "message", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } })).toBe("complete");
    expect(status("anthropic", { id: "msg_1", type: "message", stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } })).toBe("unterminated");
  });

  it("a JSON object with no generation fields at all is not evidence of a finished generation", () => {
    expect(status("openai", { ok: true })).toBe("unterminated");
    expect(status("anthropic", {})).toBe("unterminated");
    // Usage alone (minimal compatible servers) still counts as a finished generation.
    expect(status("openai", { usage: { prompt_tokens: 10, completion_tokens: 2 } })).toBe("complete");
  });
});

describe("M3 through the proxy", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it("records a queued background Responses acknowledgement as unterminated, never a baseline", async () => {
    const bodies = [
      { id: "resp_q", object: "response", status: "queued", background: true },
      { id: "resp_d", object: "response", status: "completed", usage: { input_tokens: 4000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3 } },
    ];
    let call = 0;
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(bodies[call++]));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s-q", upstreamOpenAi: upstream.url, onTurnRecorded: (t) => recorded.push(t) });
    cleanups.push(() => proxy.close());
    for (let i = 0; i < 2; i++) {
      await (await fetch(`${proxy.url}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-5", input: "hi" }) })).text();
      await proxy.drainRecordings(3000);
    }
    expect(recorded.map((t) => t.generationStatus)).toEqual(["unterminated", "complete"]);
  });
});
