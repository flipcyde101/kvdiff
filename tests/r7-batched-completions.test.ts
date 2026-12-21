import { afterEach, describe, expect, it } from "vitest";
import { createProxyServer, parseProviderBody, requestedChoiceCount } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import type { TurnRecord } from "../src/types.js";
import { closeServer, readBody, startMockUpstream } from "./helpers/http.js";

/*
 * Round 7 (Astra, conditional concern "Batched OpenAI Completions"): a legacy completions
 * request can carry several prompts, and returns `n` choices for each. The expected number of
 * choices was the raw `n`, so a finished reply to two prompts with `n: 2` (four choices, indexes
 * 0 to 3) was read as unfinished: indexes 2 and 3 were out of range.
 */
const TEXT = "/v1/completions";
const CHAT = "/v1/chat/completions";
const usage = { prompt_tokens: 10, completion_tokens: 4 };
const fin = (index: number) => ({ index, text: "x", finish_reason: "stop" });

describe("the expected number of choices counts every prompt of a legacy completions request", () => {
  it("n choices per prompt", () => {
    expect(requestedChoiceCount("openai", TEXT, { prompt: ["a", "b"], n: 2 })).toBe(4);
    expect(requestedChoiceCount("openai", TEXT, { prompt: ["a", "b"] })).toBe(2);
    expect(requestedChoiceCount("openai", TEXT, { prompt: ["a", "b", "c"], n: 1 })).toBe(3);
    expect(requestedChoiceCount("local-openai", "/completions", { prompt: [[1, 2], [3]], n: 3 })).toBe(6);
  });

  it("one prompt: a string, a token array, or none (the API's default prompt)", () => {
    expect(requestedChoiceCount("openai", TEXT, { prompt: "a", n: 2 })).toBe(2);
    expect(requestedChoiceCount("openai", TEXT, { prompt: [1, 2, 3], n: 2 })).toBe(2);
    expect(requestedChoiceCount("openai", TEXT, { n: 2 })).toBe(2);
    expect(requestedChoiceCount("openai", TEXT, { prompt: "a" })).toBeNull();
    expect(requestedChoiceCount("openai", TEXT, { prompt: ["a"] })).toBeNull();
  });

  it("an unreadable batch gives no expectation instead of a wrong one", () => {
    expect(requestedChoiceCount("openai", TEXT, { prompt: [], n: 2 })).toBeNull();
    expect(requestedChoiceCount("openai", TEXT, { prompt: ["a", 1], n: 2 })).toBeNull();
    expect(requestedChoiceCount("openai", TEXT, { prompt: { a: 1 }, n: 2 })).toBeNull();
    expect(requestedChoiceCount("openai", TEXT, null)).toBeNull();
  });

  it("chat completions have one conversation: a stray prompt member changes nothing", () => {
    expect(requestedChoiceCount("openai", CHAT, { messages: [], prompt: ["a", "b"], n: 2 })).toBe(2);
    expect(requestedChoiceCount("openai", CHAT, { messages: [], prompt: ["a", "b"] })).toBeNull();
    expect(requestedChoiceCount("anthropic", "/v1/messages", { n: 2 })).toBeNull();
  });
});

describe("a finished reply to a batched request is complete", () => {
  const status = (body: unknown, request: Record<string, unknown>) => {
    const out = parseProviderBody("openai", JSON.stringify(body), TEXT, requestedChoiceCount("openai", TEXT, request));
    return out.kind === "readable" ? out.generationStatus : "malformed";
  };

  it("the reviewer's two prompts with n = 2", () => {
    const request = { model: "gpt-3.5-turbo-instruct", prompt: ["a", "b"], n: 2 };
    expect(status({ object: "text_completion", choices: [fin(0), fin(1), fin(2), fin(3)], usage }, request)).toBe("complete");
    expect(status({ object: "text_completion", choices: [fin(3), fin(1), fin(0), fin(2)], usage }, request)).toBe("complete");
    // still exactly the expected choices
    expect(status({ choices: [fin(0), fin(1), fin(2)], usage }, request)).toBe("unterminated");
    expect(status({ choices: [fin(0), fin(1), fin(2), fin(2)], usage }, request)).toBe("unterminated");
    expect(status({ choices: [fin(0), fin(1), fin(2), fin(3), fin(4)], usage }, request)).toBe("unterminated");
    expect(status({ choices: [fin(0), fin(1), fin(2), { index: 3, text: "x", finish_reason: null }], usage }, request)).toBe("unterminated");
  });

  it("two prompts without n need both choices", () => {
    const request = { model: "m", prompt: ["a", "b"] };
    expect(status({ choices: [fin(0), fin(1)], usage }, request)).toBe("complete");
    expect(status({ choices: [fin(0)], usage }, request)).toBe("unterminated");
  });
});

describe("through the proxy", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it("records the finished batched completion as complete", async () => {
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "cmpl-1", object: "text_completion", model: "gpt-3.5-turbo-instruct", choices: [fin(0), fin(1), fin(2), fin(3)], usage }));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s-batch", upstreamOpenAi: upstream.url, onTurnRecorded: (t) => recorded.push(t) });
    cleanups.push(() => proxy.close());
    const res = await fetch(`${proxy.url}/v1/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-3.5-turbo-instruct", prompt: ["a", "b"], n: 2 }),
    });
    await res.text();
    await proxy.drainRecordings(3000);
    expect(recorded.map((t) => t.generationStatus)).toEqual(["complete"]);
  });
});
