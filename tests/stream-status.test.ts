import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { StreamingUsageSseParser } from "../src/proxy/sse.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { ProviderKind, TurnRecord } from "../src/types.js";
import { closeServer, readBody, startMockUpstream, waitFor } from "./helpers/http.js";

const frame = (obj: unknown, event?: string) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(obj)}\n\n`;

function parse(provider: ProviderKind, frames: string[]) {
  const p = new StreamingUsageSseParser(provider);
  for (const f of frames) p.push(Buffer.from(f));
  return p.finish();
}

const anthropicStart = frame(
  {
    type: "message_start",
    message: { usage: { input_tokens: 20, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 0, output_tokens: 1 } },
  },
  "message_start"
);
const anthropicDelta = frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } }, "message_delta");
const anthropicStop = frame({ type: "message_stop" }, "message_stop");
const anthropicError = frame({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "error");

// M3: a provider can fail a generation inside a stream that still ends cleanly over HTTP 200.
describe("M3: provider-level stream outcome is tracked apart from the HTTP transport", () => {
  it("anthropic: message_stop terminates; an error event is a provider error", () => {
    expect(parse("anthropic", [anthropicStart, anthropicDelta, anthropicStop]).outcome).toEqual({ terminal: true, providerError: null });
    const failed = parse("anthropic", [anthropicStart, anthropicError]);
    expect(failed.outcome).toEqual({ terminal: false, providerError: "overloaded_error" });
    // The partial usage from message_start is still reported, so the status is what keeps it out.
    expect(failed.usage.usageAvailable).toBe(true);
    expect(parse("anthropic", [anthropicStart, anthropicDelta]).outcome).toEqual({ terminal: false, providerError: null });
  });

  it("openai chat: [DONE] or a finish_reason terminates; an error frame is a provider error", () => {
    const chunk = frame({ choices: [{ delta: { content: "hi" }, finish_reason: null }] });
    const finish = frame({ choices: [{ delta: {}, finish_reason: "stop" }] });
    expect(parse("openai", [chunk, finish, "data: [DONE]\n\n"]).outcome).toEqual({ terminal: true, providerError: null });
    expect(parse("openai", [chunk, "data: [DONE]\n\n"]).outcome.terminal).toBe(true);
    expect(parse("local-openai", [chunk, finish]).outcome.terminal).toBe(true);
    expect(parse("openai", [chunk]).outcome).toEqual({ terminal: false, providerError: null });
    expect(parse("openai", [chunk, frame({ error: { type: "server_error", message: "boom" } })]).outcome).toEqual({
      terminal: false,
      providerError: "server_error",
    });
    // llama.cpp native /completion ends with stop: true
    expect(parse("local-openai", [frame({ content: "x", stop: false }), frame({ content: "", stop: true })]).outcome.terminal).toBe(true);
  });

  it("openai responses: completed and incomplete terminate; failed and error events are provider errors", () => {
    const created = frame({ type: "response.created", response: { id: "resp_1" } }, "response.created");
    expect(parse("openai", [created, frame({ type: "response.completed", response: { usage: { input_tokens: 5 } } })]).outcome).toEqual({
      terminal: true,
      providerError: null,
    });
    expect(parse("openai", [created, frame({ type: "response.incomplete", response: {} })]).outcome.terminal).toBe(true);
    expect(
      parse("openai", [created, frame({ type: "response.failed", response: { error: { code: "server_error" } } })]).outcome.providerError
    ).toBe("server_error");
    expect(parse("openai", [created, frame({ type: "error", code: "rate_limit_exceeded", message: "slow down" })]).outcome.providerError).toBe(
      "rate_limit_exceeded"
    );
  });

  it("gemini: a finishReason terminates; an error chunk is a provider error", () => {
    const part = frame({ candidates: [{ content: { parts: [{ text: "a" }] } }], usageMetadata: { promptTokenCount: 10 } });
    const last = frame({ candidates: [{ content: { parts: [{ text: "b" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10 } });
    expect(parse("gemini", [part, last]).outcome).toEqual({ terminal: true, providerError: null });
    expect(parse("gemini", [part]).outcome.terminal).toBe(false);
    expect(parse("gemini", [part, frame({ error: { code: 503, status: "UNAVAILABLE", message: "busy" } })]).outcome.providerError).toBe("UNAVAILABLE");
  });
});

describe("M3: incomplete generations are recorded but never used as a baseline", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it("records a 200 stream that carried an error event as provider_error and skips it as a baseline", async () => {
    const replies = [
      [anthropicStart, anthropicDelta, anthropicStop],
      [anthropicStart, anthropicError],
      [anthropicStart, anthropicDelta, anthropicStop],
    ];
    let call = 0;
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(replies[Math.min(call++, replies.length - 1)].join(""));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-m3",
      upstreamAnthropic: upstream.url,
      onTurnRecorded: (t) => recorded.push(t),
    });
    cleanups.push(() => proxy.close());

    const body = (n: number) =>
      JSON.stringify({
        model: "claude-sonnet-4-5",
        stream: true,
        system: "You are a careful assistant.",
        messages: [
          { role: "user", content: "hello there" },
          ...Array.from({ length: n }, (_, i) => [
            { role: "assistant", content: `answer ${i}` },
            { role: "user", content: `follow-up ${i}` },
          ]).flat(),
        ],
      });
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: body(i),
      });
      expect(r.status).toBe(200);
      await r.text();
      await waitFor(() => recorded.length > i, 3000, `turn ${i + 1}`);
    }

    const [t1, t2, t3] = store.getSessionTurns("s-m3");
    expect(t1.generationStatus).toBe("complete");
    expect(t2.generationStatus).toBe("provider_error");
    expect(t3.generationStatus).toBe("complete");
    // The third turn is compared with the first: the failed second one is not a baseline.
    expect(t3.diagnosis.prevTurnIndex).toBe(t1.turnIndex);
    const fp = extractConversationFingerprint("anthropic", Buffer.from(body(3)));
    expect(store.findBaselineTurn("s-m3", "anthropic", fp)?.id).toBe(t3.id);

    // The status reaches the session API as well.
    const api = await fetch(`${proxy.url}/__kvdiff/api/sessions/s-m3/turns`, {
      headers: { authorization: `Bearer ${proxy.accessToken}` },
    });
    const summaries = (await api.json()) as Array<{ generationStatus?: string }>;
    expect(summaries.map((s) => s.generationStatus)).toEqual(["complete", "provider_error", "complete"]);
  });

  it("records a stream that ended without the terminal event as unterminated", async () => {
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end([anthropicStart, anthropicDelta].join(""));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-m3u",
      upstreamAnthropic: upstream.url,
      onTurnRecorded: (t) => recorded.push(t),
    });
    cleanups.push(() => proxy.close());
    const r = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    await r.text();
    await waitFor(() => recorded.length === 1, 3000, "the turn");
    expect(recorded[0].generationStatus).toBe("unterminated");
    expect(store.findBaselineTurn("s-m3u", "anthropic", extractConversationFingerprint("anthropic", Buffer.from('{"messages":[{"role":"user","content":"hi"}]}')))).toBeNull();
  });

  it("marks a non-streaming 200 body that is a provider error object as provider_error", async () => {
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "server_error", message: "gateway said no" }, usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } } }));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-m3j",
      upstreamOpenAi: upstream.url,
      onTurnRecorded: (t) => recorded.push(t),
    });
    cleanups.push(() => proxy.close());
    const r = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] }),
    });
    await r.text();
    await waitFor(() => recorded.length === 1, 3000, "the turn");
    expect(recorded[0].generationStatus).toBe("provider_error");
  });
  async function geminiProxy(sessionId: string, body: string) {
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: sessionId,
      upstreamGemini: upstream.url,
      onTurnRecorded: (t) => recorded.push(t),
    });
    cleanups.push(() => proxy.close());
    const req = { contents: [{ role: "user", parts: [{ text: "hi" }] }] };
    const r = await fetch(`${proxy.url}/v1beta/models/gemini-2.5-pro:streamGenerateContent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    await r.text();
    await proxy.drainRecordings(3000);
    const baseline = store.findBaselineTurn(sessionId, "gemini", extractConversationFingerprint("gemini", Buffer.from(JSON.stringify(req))));
    return { recorded, baseline };
  }

  it("gemini JSON-array stream without a finishReason is unterminated and never a baseline (same as SSE)", async () => {
    const partial = JSON.stringify([
      { candidates: [{ content: { parts: [{ text: "Hel" }] } }], usageMetadata: { promptTokenCount: 4000, cachedContentTokenCount: 3000 } },
    ]);
    const { recorded, baseline } = await geminiProxy("s-m3g", partial);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].generationStatus).toBe("unterminated");
    expect(recorded[0].usage.usageAvailable).toBe(true);
    expect(baseline).toBeNull();
  });

  it("gemini JSON-array stream that ends with a finishReason is complete; an error chunk is a provider error", async () => {
    const done = JSON.stringify([
      { candidates: [{ content: { parts: [{ text: "Hel" }] } }] },
      { candidates: [{ content: { parts: [{ text: "lo" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 4000 } },
    ]);
    const ok = await geminiProxy("s-m3g2", done);
    expect(ok.recorded[0].generationStatus).toBe("complete");
    expect(ok.baseline?.id).toBe(ok.recorded[0].id);
    const failed = JSON.stringify([
      { candidates: [{ content: { parts: [{ text: "Hel" }] } }], usageMetadata: { promptTokenCount: 4000 } },
      { error: { code: 503, status: "UNAVAILABLE", message: "overloaded" } },
    ]);
    const bad = await geminiProxy("s-m3g3", failed);
    expect(bad.recorded[0].generationStatus).toBe("provider_error");
    expect(bad.baseline).toBeNull();
  });

  it("a 200 response whose body is not readable JSON is never recorded as a complete generation", async () => {
    for (const [i, body] of ['{"candidates":[{"content":', "", '"just a string"'].entries()) {
      const { recorded, baseline } = await geminiProxy(`s-m3bad${i}`, body);
      expect(recorded, JSON.stringify(body)).toEqual([]);
      expect(baseline).toBeNull();
    }
  });
  it("openai response.incomplete: terminal and classified complete, so it is baseline-eligible (explicit policy)", async () => {
    // Policy: response.incomplete (e.g. max_output_tokens) cut the OUTPUT short; the provider read
    // the whole prompt and reported final usage, which is all a cache baseline needs. A stream with
    // no terminal event at all stays unterminated and is never a baseline.
    const created = frame({ type: "response.created", response: { id: "resp_inc" } }, "response.created");
    const incomplete = frame(
      { type: "response.incomplete", response: { id: "resp_inc", status: "incomplete", usage: { input_tokens: 5000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 16 } } },
      "response.incomplete"
    );
    for (const [session, frames, status] of [
      ["s-inc", [created, incomplete], "complete"],
      ["s-inc-cut", [created], "unterminated"],
    ] as const) {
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
        defaultSessionId: session,
        upstreamOpenAi: upstream.url,
        onTurnRecorded: (t) => recorded.push(t),
      });
      cleanups.push(() => proxy.close());
      const body = { model: "gpt-5", stream: true, input: "hi" };
      await (await fetch(`${proxy.url}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).text();
      await proxy.drainRecordings(3000);
      expect(recorded[0].generationStatus).toBe(status);
      const baseline = store.findBaselineTurn(session, "openai", extractConversationFingerprint("openai", Buffer.from(JSON.stringify(body))));
      expect(baseline?.id ?? null).toBe(status === "complete" ? recorded[0].id : null);
    }
  });
});
