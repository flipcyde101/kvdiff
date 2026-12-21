import { afterEach, describe, expect, it } from "vitest";
import { createProxyServer, expectedChoiceCount, parseProviderBody, requestedChoiceCount } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import type { TurnRecord } from "../src/types.js";
import { closeServer, readBody, startMockUpstream } from "./helpers/http.js";

/*
 * Astra round 9 M3: a buffered Chat reply to a request for one choice (`n: 1`, or no `n`) was
 * judged against the reply's own choice count, because the requested count is null for one choice
 * (the stream accumulator's convention). Two finished choices with indexes 0 and 1 therefore
 * passed as a complete generation. A buffered reply is now judged against the known count, one
 * included; only a request kvdiff cannot read leaves the count unknown.
 */
const CHAT = "/v1/chat/completions";
const TEXT = "/v1/completions";
const usage = { prompt_tokens: 10, completion_tokens: 4 };
const fin = (index: number) => ({ index, message: { role: "assistant", content: "x" }, finish_reason: "stop" });
const reply = (n: number) => ({ object: "chat.completion", choices: Array.from({ length: n }, (_, i) => fin(i)), usage });

describe("the expected choice count for a buffered reply", () => {
  it("is known for one choice too", () => {
    expect(expectedChoiceCount("openai", CHAT, { messages: [], n: 1 })).toBe(1);
    expect(expectedChoiceCount("openai", CHAT, { messages: [] })).toBe(1);
    expect(expectedChoiceCount("openai", CHAT, { messages: [], n: 3 })).toBe(3);
    expect(expectedChoiceCount("openai", TEXT, { prompt: "a" })).toBe(1);
    expect(expectedChoiceCount("openai", TEXT, { prompt: ["a", "b"], n: 2 })).toBe(4);
  });

  it("is unknown when the request cannot be read or is not a choice route", () => {
    expect(expectedChoiceCount("openai", CHAT, null)).toBeNull();
    expect(expectedChoiceCount("openai", TEXT, { prompt: [], n: 2 })).toBeNull();
    expect(expectedChoiceCount("anthropic", "/v1/messages", { n: 2 })).toBeNull();
  });

  it("control: the stream convention is unchanged (null for one choice)", () => {
    expect(requestedChoiceCount("openai", CHAT, { messages: [], n: 1 })).toBeNull();
    expect(requestedChoiceCount("openai", CHAT, { messages: [] })).toBeNull();
    expect(requestedChoiceCount("openai", CHAT, { messages: [], n: 3 })).toBe(3);
  });
});

describe("a buffered Chat reply is judged against the requested count", () => {
  const status = (body: unknown, request: Record<string, unknown> | null) => {
    const out = parseProviderBody("openai", JSON.stringify(body), CHAT, expectedChoiceCount("openai", CHAT, request));
    return out.kind === "readable" ? out.generationStatus : "malformed";
  };

  it.each([
    ["explicit n: 1", { model: "m", messages: [], n: 1 }],
    ["the default single choice", { model: "m", messages: [] }],
  ])("%s: two choices are not complete, one is", (_label, request) => {
    expect(status(reply(2), request)).toBe("unterminated");
    expect(status(reply(1), request)).toBe("complete");
  });

  it("a batch of three needs all three", () => {
    const request = { model: "m", messages: [], n: 3 };
    expect(status(reply(3), request)).toBe("complete");
    expect(status(reply(2), request)).toBe("unterminated");
    expect(status(reply(4), request)).toBe("unterminated");
  });

  it("a genuinely unknown expectation still takes the reply's own count", () => {
    expect(status(reply(2), null)).toBe("complete");
  });
});

describe("through the proxy", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function record(request: Record<string, unknown>, choices: number): Promise<TurnRecord[]> {
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "chatcmpl-1", model: "gpt-5", ...reply(choices) }));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s-m3", upstreamOpenAi: upstream.url, onTurnRecorded: (t) => recorded.push(t) });
    cleanups.push(() => proxy.close());
    const res = await fetch(`${proxy.url}${CHAT}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
    await res.text();
    await proxy.drainRecordings(3000);
    return recorded;
  }

  it("records two choices to a one-choice request as unfinished", async () => {
    expect((await record({ model: "gpt-5", messages: [{ role: "user", content: "hi" }] }, 2)).map((t) => t.generationStatus)).toEqual(["unterminated"]);
  });

  it("control: records the one expected choice as complete", async () => {
    expect((await record({ model: "gpt-5", messages: [{ role: "user", content: "hi" }], n: 1 }, 1)).map((t) => t.generationStatus)).toEqual(["complete"]);
  });
});
