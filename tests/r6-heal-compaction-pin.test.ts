import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import type { TurnRecord } from "../src/types.js";
import { SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";

/**
 * 6A01 / 6A07 (round 6): --heal-timestamps never takes a clock from a provisional compaction
 * comparison. A request is pinned only against the store's ordinary baseline, and only when no
 * compaction comparison is possible for it; otherwise it is forwarded as sent. The forwarded body
 * and the comparison the recording keeps are checked together.
 */

const bigTools = [{ name: "bash_exec", description: "Execute a shell command. " + "x".repeat(15_000), input_schema: { type: "object" } }];
const sys = (clock: string) => [{ type: "text", text: `You are Claude Code, an interactive CLI coding agent.\nCurrent time: ${clock}` }];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests again.` }));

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
      onTurnRecorded: (t) => recorded.push(t),
    });
    stops.push(() => proxy.close());
    return async (clock: string, n: number) => {
      await (
        await fetch(`${proxy.url}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
          // One Claude Code session (its hashed metadata.user_id is the conversation key): without one
          // no compaction comparison exists at all (H4).
          body: JSON.stringify({ metadata: claudeCodeMetadata(SESSION_A), model: "claude-sonnet-4-5", system: sys(clock), tools: bigTools, messages: history(n) }),
        })
      ).text();
      const want = seen.length;
      for (let i = 0; i < 300 && recorded.length < want; i++) await new Promise((r) => setTimeout(r, 10));
    };
  };
  return { seen, recorded, proxyWith };
}

describe("6A01 (round 6): a compaction comparison never supplies the forwarded clock", () => {
  it("the reviewer's branching history: the continuation is pinned to its proven ancestor, never to the long branch", async () => {
    const { seen, recorded, proxyWith } = await setup();
    const seed = await proxyWith(false);
    await seed("09:00:00", 1);
    await seed("09:40:00", 19);
    await seed("09:40:00", 21);
    const healing = await proxyWith(true);
    await healing("09:45:00", 3);
    expect(seen).toHaveLength(4);
    expect(seen[3].system[0].text).toContain("Current time: 09:00:00");
    expect(recorded[3].diagnosis.prevTurnIndex).toBe(recorded[0].turnIndex);
  });

  it("a request with a possible compaction comparison is forwarded as sent", async () => {
    const { seen, recorded, proxyWith } = await setup();
    const seed = await proxyWith(false);
    await seed("09:00:00", 1);
    await seed("09:40:00", 19);
    await seed("09:40:00", 21);
    const healing = await proxyWith(true);
    // Same system as the long branch: the store has a provisional compaction comparison and a
    // shorter proven ancestor with another clock. Neither may decide the live clock.
    await healing("09:40:00", 3);
    expect(seen[3].system[0].text).toContain("Current time: 09:40:00");
    expect(recorded[3].healed).toBe(false);
    expect(recorded[3].diagnosis.prevTurnIndex).toBe(recorded[0].turnIndex);
  });
});
