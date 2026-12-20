import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { TurnRecord } from "../src/types.js";
import { SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";

/**
 * A request shaped like a compaction of the newest long turn, but without an agent's continuation
 * structure, falls back to its proven shorter ancestor. Under --no-store-body that ancestor's body
 * lives only in proxy memory (the turns share one Claude Code session, whose hashed metadata.user_id
 * is the conversation key, without which no compaction comparison exists at all, H4): the fallback
 * must still be compared with it (the store gets the pure diagnosis, `diagnose`), not re-diagnosed
 * bodiless, and must name the ancestor it was compared with.
 */

const system = [{ type: "text", text: "You are Claude Code, an interactive CLI coding agent.", cache_control: { type: "ephemeral" } }];
const bigTools = [{ name: "bash_exec", description: "Execute a shell command. " + "x".repeat(15_000), input_schema: { type: "object" } }];
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests again.` }));

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (stops.length) await stops.pop()!();
});

function startUpstream(): Promise<string> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ usage: { input_tokens: 9_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 } }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("bad addr");
      stops.push(() => new Promise<void>((r) => server.close(() => r())));
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

async function run(noStoreBody: boolean): Promise<{ turns: TurnRecord[]; store: KvStore }> {
  const upstream = await startUpstream();
  const store = new KvStore(":memory:");
  const recorded: TurnRecord[] = [];
  const proxy = await createProxyServer({
    store,
    port: 0,
    heal: false,
    noStoreBody,
    defaultSessionId: "s",
    upstreamAnthropic: upstream,
    onTurnRecorded: (t) => recorded.push(t),
  });
  stops.push(async () => {
    await proxy.close();
    store.close();
  });
  for (const n of [1, 19, 21, 3]) {
    const resp = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ metadata: claudeCodeMetadata(SESSION_A), model: "claude-sonnet-4-5", system, tools: bigTools, messages: history(n) }),
    });
    await resp.text();
    for (let i = 0; i < 300 && recorded.length < [1, 19, 21, 3].indexOf(n) + 1; i++) await new Promise((r) => setTimeout(r, 10));
  }
  expect(recorded).toHaveLength(4);
  return { turns: recorded, store };
}

describe("privacy mode: a rejected compaction comparison falls back with the memory-only body", () => {
  it("the scenario has both a provisional compaction candidate and a shorter proven ancestor", async () => {
    const { turns, store } = await run(false);
    const raw = Buffer.from(JSON.stringify({ metadata: claudeCodeMetadata(SESSION_A), model: "claude-sonnet-4-5", system, tools: bigTools, messages: history(3) }), "utf8");
    const sel = store.selectBaseline("s", "anthropic", extractConversationFingerprint("anthropic", raw), { startedAtMs: turns[3].requestStartedMs });
    expect(sel.compactionCandidate?.turnIndex).toBe(turns[2].turnIndex);
    expect(sel.turn?.turnIndex).toBe(turns[0].turnIndex);
    expect(turns[3].diagnosis.prevTurnIndex).toBe(turns[0].turnIndex);
    expect(turns[3].diagnosis.locationUnavailable).toBeUndefined();
  });

  it("compares with the ancestor's in-memory body, as with stored bodies", async () => {
    const stored = (await run(false)).turns[3].diagnosis;
    const priv = (await run(true)).turns[3].diagnosis;
    expect(priv.prevTurnIndex).toBe(stored.prevTurnIndex);
    expect(priv.locationUnavailable).toBeUndefined();
    expect(priv.kind).toBe(stored.kind);
    expect(priv.byteOffset).toBe(stored.byteOffset);
    expect(priv.jsonPath).toBe(stored.jsonPath);
    expect(priv.excerptRedacted).toBe("privacy");
  });
});
