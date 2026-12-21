import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { TurnRecord } from "../src/types.js";

/**
 * Neon T02: the Responses API `conversation` parameter attaches a request to a server-side
 * conversation whose items the provider puts in front of the request's own input. Two requests in
 * different server conversations are different conversations whatever their bodies share, so the
 * conversation is part of the request's conversation identity: a turn of one is never the baseline
 * of the other, and --heal-timestamps never pins one with the other's clock. Within one server
 * conversation the ordinary rules apply, as without the parameter.
 */

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (stops.length) await stops.pop()!();
});

async function setup() {
  const seen: Array<Record<string, unknown>> = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: `resp_${seen.length}`, object: "response", status: "completed", model: "gpt-5", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 9_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10 } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const addr = upstream.address();
  if (!addr || typeof addr === "string") throw new Error("bad addr");
  stops.push(() => new Promise<void>((r) => upstream.close(() => r())));
  const store = new KvStore(":memory:");
  stops.push(async () => store.close());
  const recorded: TurnRecord[] = [];
  const proxy = await createProxyServer({
    store, port: 0, heal: false, healTimestamps: true, defaultSessionId: "s",
    upstreamOpenAi: `http://127.0.0.1:${addr.port}`,
    onTurnRecorded: (t) => recorded.push(t),
  });
  stops.push(() => proxy.close());
  const send = async (body: unknown) => {
    await (await fetch(`${proxy.url}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).text();
    const want = seen.length;
    for (let i = 0; i < 300 && recorded.length < want; i++) await new Promise((r) => setTimeout(r, 10));
  };
  return { seen, recorded, send };
}

const body = (conversation: unknown, clock: string, input: unknown = "continue") => ({
  model: "gpt-5",
  ...(conversation === undefined ? {} : { conversation }),
  instructions: `You are a careful coding agent.\nCurrent time: ${clock}`,
  input,
});
const fp = (b: unknown) => extractConversationFingerprint("openai", Buffer.from(JSON.stringify(b), "utf8"));

describe("T02: a Responses `conversation` is part of the conversation identity", () => {
  it("fingerprints: two server conversations never share a key, and the id spellings agree", () => {
    const a = fp(body("conv_A", "09:00"));
    expect(a.explicitKey).not.toBeNull();
    expect(fp(body("conv_B", "09:00")).explicitKey).not.toBe(a.explicitKey);
    expect(fp(body({ id: "conv_A" }, "10:00")).explicitKey).toBe(a.explicitKey);
    // Without the parameter nothing changes.
    expect(fp(body(undefined, "09:00")).explicitKey).toBeNull();
    // A client cache key still partitions within the conversation.
    const keyed = fp({ ...body("conv_A", "09:00"), prompt_cache_key: "k" });
    expect(keyed.explicitKey).not.toBe(a.explicitKey);
    expect(keyed.explicitKey).not.toBe(fp({ ...body(undefined, "09:00"), prompt_cache_key: "k" }).explicitKey);
  });

  it("--heal-timestamps never pins one server conversation with another's clock", async () => {
    const { seen, recorded, send } = await setup();
    await send(body("conv_A", "09:00"));
    await send(body("conv_B", "10:00"));
    expect(seen[1].instructions).toContain("Current time: 10:00");
    expect(recorded[1].healed).toBe(false);
    // Nor is the other conversation's turn its comparison.
    expect(recorded[1].diagnosis.prevTurnIndex ?? null).toBeNull();
  });

  it("control: the same request without `conversation` is still pinned to its ancestor", async () => {
    const { seen, recorded, send } = await setup();
    await send(body(undefined, "09:00"));
    await send(body(undefined, "10:00"));
    expect(seen[1].instructions).toContain("Current time: 09:00");
    expect(recorded[1].healed).toBe(true);
  });

  it("control: within one server conversation the ordinary rules still apply", async () => {
    const { seen, recorded, send } = await setup();
    await send(body("conv_A", "09:00"));
    await send(body({ id: "conv_A" }, "10:00"));
    expect(seen[1].instructions).toContain("Current time: 09:00");
    expect(recorded[1].healed).toBe(true);
  });
});
