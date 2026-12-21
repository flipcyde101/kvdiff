import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import type { TurnRecord } from "../src/types.js";

/**
 * N03: --heal-timestamps takes the forwarded clock from an earlier turn, so that turn must be this
 * request's own past: a proven ancestor (its history is a prefix of this request's), recorded on
 * the same operation. An inferred comparison (an edited or concurrent branch that only shares the
 * opener) or a turn of another operation never supplies the clock; the request is forwarded as sent.
 */

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (stops.length) await stops.pop()!();
});

const OPENER = "Fix the duplicate charge race.";

async function setup(provider: "anthropic" | "openai") {
  const seen: Array<{ path: string; body: Record<string, unknown> }> = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const path = req.url ?? "";
      seen.push({ path, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      res.writeHead(200, { "content-type": "application/json" });
      if (path.endsWith("/messages")) {
        res.end(JSON.stringify({ id: `msg_${seen.length}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 9_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 } }));
      } else if (path.endsWith("/chat/completions")) {
        res.end(JSON.stringify({ id: `chatcmpl-${seen.length}`, object: "chat.completion", model: "gpt-5", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 9_000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } } }));
      } else {
        res.end(JSON.stringify({ id: `resp_${seen.length}`, object: "response", status: "completed", model: "gpt-5", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 9_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10 } }));
      }
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const addr = upstream.address();
  if (!addr || typeof addr === "string") throw new Error("bad addr");
  stops.push(() => new Promise<void>((r) => upstream.close(() => r())));
  const store = new KvStore(":memory:");
  stops.push(async () => store.close());
  const recorded: TurnRecord[] = [];
  const proxyWith = async (healTimestamps: boolean) => {
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      healTimestamps,
      defaultSessionId: "s",
      upstreamAnthropic: `http://127.0.0.1:${addr.port}`,
      upstreamOpenAi: `http://127.0.0.1:${addr.port}`,
      onTurnRecorded: (t) => recorded.push(t),
    });
    stops.push(() => proxy.close());
    return async (path: string, body: unknown) => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (provider === "anthropic") headers["anthropic-version"] = "2023-06-01";
      await (await fetch(`${proxy.url}${path}`, { method: "POST", headers, body: JSON.stringify(body) })).text();
      const want = seen.length;
      for (let i = 0; i < 300 && recorded.length < want; i++) await new Promise((r) => setTimeout(r, 10));
    };
  };
  return { seen, recorded, proxyWith };
}

const anthropicBody = (clock: string, messages: Array<{ role: string; content: string }>) => ({
  model: "claude-sonnet-4-5",
  max_tokens: 64,
  system: [{ type: "text", text: `You are a careful coding agent.\nCurrent time: ${clock}` }],
  messages,
});
const systemText = (body: Record<string, unknown>) => (body.system as Array<{ text: string }>)[0].text;

describe("N03: --heal-timestamps pins only against a proven ancestor of the same operation", () => {
  const branchA = [
    { role: "user", content: OPENER },
    { role: "assistant", content: "Branch A: I will lock the row first." },
    { role: "user", content: "Go on with branch A." },
  ];

  it("control: a request that continues the stored turn is pinned to its clock", async () => {
    const { seen, recorded, proxyWith } = await setup("anthropic");
    await (await proxyWith(false))("/v1/messages", anthropicBody("09:00:00", branchA));
    const healing = await proxyWith(true);
    await healing("/v1/messages", anthropicBody("09:45:00", [...branchA, { role: "assistant", content: "Locked." }, { role: "user", content: "Now test it." }]));
    expect(systemText(seen[1].body)).toContain("Current time: 09:00:00");
    expect(recorded[1].healed).toBe(true);
  });

  it("a branch that only shares the opener (an inferred, edited comparison) keeps its own clock", async () => {
    const { seen, recorded, proxyWith } = await setup("anthropic");
    await (await proxyWith(false))("/v1/messages", anthropicBody("09:00:00", branchA));
    const healing = await proxyWith(true);
    // Same opener, different second message: another branch (a concurrent subagent, or an edit).
    // The store can only infer the comparison, so its clock is not this conversation's.
    const branchB = [
      { role: "user", content: OPENER },
      { role: "assistant", content: "Branch B: I will add an idempotency key." },
      { role: "user", content: "Go on with branch B." },
      { role: "assistant", content: "Added." },
      { role: "user", content: "Now test it." },
    ];
    await healing("/v1/messages", anthropicBody("09:45:00", branchB));
    expect(seen).toHaveLength(2);
    expect(systemText(seen[1].body)).toContain("Current time: 09:45:00");
    expect(recorded[1].healed).toBe(false);
    expect(recorded[1].healChanges.join(" ")).not.toContain("pinned");
    // The recording still compares with that turn, and says the comparison is inferred.
    expect(recorded[1].diagnosis.prevTurnIndex).toBe(recorded[0].turnIndex);
  });

  it("a turn of another operation never supplies the clock, even as a proven ancestor", async () => {
    const { seen, recorded, proxyWith } = await setup("openai");
    const seed = await proxyWith(false);
    // A chat completion whose body also carries a gateway's `instructions` member: not part of the
    // Chat Completions operation, so healing never reads it there.
    await seed("/v1/chat/completions", {
      model: "gpt-5",
      instructions: "You are a careful coding agent.\nCurrent time: 09:00:00",
      messages: [{ role: "user", content: OPENER }],
    });
    const healing = await proxyWith(true);
    await healing("/v1/responses", {
      model: "gpt-5",
      instructions: "You are a careful coding agent.\nCurrent time: 09:45:00",
      input: [
        { role: "user", content: OPENER },
        { role: "assistant", content: "ok" },
        { role: "user", content: "Now test it." },
      ],
    });
    expect(seen.map((s) => s.path)).toEqual(["/v1/chat/completions", "/v1/responses"]);
    // The chat turn is this request's ancestor by history, which is what makes it the baseline.
    expect(recorded[1].diagnosis.prevTurnIndex).toBe(recorded[0].turnIndex);
    expect(seen[1].body.instructions).toBe("You are a careful coding agent.\nCurrent time: 09:45:00");
    expect(recorded[1].healed).toBe(false);
  });

  it("control: a Responses turn pins the next Responses request of the same conversation", async () => {
    const { seen, recorded, proxyWith } = await setup("openai");
    await (await proxyWith(false))("/v1/responses", {
      model: "gpt-5",
      instructions: "You are a careful coding agent.\nCurrent time: 09:00:00",
      input: [{ role: "user", content: OPENER }],
    });
    const healing = await proxyWith(true);
    await healing("/v1/responses", {
      model: "gpt-5",
      instructions: "You are a careful coding agent.\nCurrent time: 09:45:00",
      input: [
        { role: "user", content: OPENER },
        { role: "assistant", content: "ok" },
        { role: "user", content: "Now test it." },
      ],
    });
    expect(seen[1].body.instructions).toBe("You are a careful coding agent.\nCurrent time: 09:00:00");
    expect(recorded[1].healed).toBe(true);
  });
});
