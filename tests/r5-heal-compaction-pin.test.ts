import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import type { TurnRecord } from "../src/types.js";
import { SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";

/**
 * Round 6 (6A01): --heal-timestamps never pins a compaction. The long turn it compacts is only a
 * provisional comparison (the recording may reject it), so a request with a possible compaction
 * comparison, or no ordinary baseline, is forwarded with its own clock.
 */

const bigTools = [{ name: "bash_exec", description: "Execute a shell command. " + "x".repeat(15_000), input_schema: { type: "object" } }];
const sys = (clock: string) => [
  { type: "text", text: `You are Claude Code, an interactive CLI coding agent.\nCurrent time: ${clock}`, cache_control: { type: "ephemeral" } },
];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests again.` }));
const CC_SUMMARY =
  "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: " +
  "a per-event lock now serializes the webhook deliveries. " + "y".repeat(600);

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (stops.length) await stops.pop()!();
});

async function setup() {
  const seen: Array<{ system: Array<{ text: string }> }> = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ usage: { input_tokens: 9_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const addr = upstream.address();
  if (!addr || typeof addr === "string") throw new Error("bad addr");
  stops.push(() => new Promise<void>((r) => upstream.close(() => r())));
  const store = new KvStore(":memory:");
  const recorded: TurnRecord[] = [];
  const proxy = await createProxyServer({
    store,
    port: 0,
    heal: false,
    healTimestamps: true,
    defaultSessionId: "s",
    upstreamAnthropic: `http://127.0.0.1:${addr.port}`,
    onTurnRecorded: (t) => recorded.push(t),
  });
  stops.push(async () => {
    await proxy.close();
    store.close();
  });
  const post = async (body: unknown) => {
    await (
      await fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify(body),
      })
    ).text();
    const want = seen.length;
    for (let i = 0; i < 300 && recorded.length < want; i++) await new Promise((r) => setTimeout(r, 10));
  };
  return { seen, recorded, post };
}

describe("--heal-timestamps forwards a compaction as sent", () => {
  it("a Claude Code continuation keeps its own clock", async () => {
    const { seen, recorded, post } = await setup();
    // One Claude Code session (its hashed metadata.user_id is the conversation key, H4). The clock
    // change makes another system prompt, so no comparison exists to pin against, keyed or not.
    await post({ metadata: claudeCodeMetadata(SESSION_A), model: "claude-sonnet-4-5", system: sys("09:00:00"), tools: bigTools, messages: history(20) });
    await post({ metadata: claudeCodeMetadata(SESSION_A), model: "claude-sonnet-4-5", system: sys("09:40:00"), tools: bigTools, messages: [{ role: "user", content: CC_SUMMARY }] });
    expect(seen).toHaveLength(2);
    expect(seen[1].system[0].text).toContain("Current time: 09:40:00");
    expect(recorded[1].healed).toBe(false);
  });

  it("a request whose system prompt differs beyond its clock is not pinned to the newest turn", async () => {
    const { seen, recorded, post } = await setup();
    await post({ model: "claude-sonnet-4-5", system: sys("09:00:00"), tools: bigTools, messages: history(20) });
    const other = [{ type: "text", text: "You are a release-notes writer.\nCurrent time: 09:40:00" }];
    await post({ model: "claude-sonnet-4-5", system: other, tools: bigTools, messages: [{ role: "user", content: CC_SUMMARY }] });
    expect(seen[1].system[0].text).toContain("Current time: 09:40:00");
    expect(recorded[1].healed).toBe(false);
  });

  it("an ordinary follow-up still pins against its ancestor", async () => {
    const { seen, post } = await setup();
    await post({ model: "claude-sonnet-4-5", system: sys("09:00:00"), tools: bigTools, messages: history(1) });
    await post({ model: "claude-sonnet-4-5", system: sys("09:05:00"), tools: bigTools, messages: history(3) });
    expect(seen[1].system[0].text).toContain("Current time: 09:00:00");
  });
});
