import { afterEach, describe, expect, it, vi } from "vitest";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import type { TurnRecord } from "../src/types.js";
import { closeServer, readBody, startMockUpstream } from "./helpers/http.js";

describe("A05: request start keeps the real wall-clock time", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it("requests in the same final millisecond of a day stay on that day and still order by arrival", async () => {
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "chatcmpl-x", usage: { prompt_tokens: 10, completion_tokens: 1 } }));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s-a05", upstreamOpenAi: upstream.url, onTurnRecorded: (t) => recorded.push(t) });
    cleanups.push(() => proxy.close());

    const lastMs = Date.UTC(2026, 11, 31, 23, 59, 59, 999);
    const realNow = Date.now.bind(Date);
    let frozen = true;
    vi.spyOn(Date, "now").mockImplementation(() => (frozen ? lastMs : realNow()));
    const send = (content: string) =>
      fetch(`${proxy.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4.1", messages: [{ role: "user", content }] }),
      }).then((r) => r.text());
    // Unrelated traffic in between must not move the clock either.
    await fetch(`${proxy.url}/v1/models`).then((r) => r.text()).catch(() => "");
    await Promise.all([send("a"), send("b"), send("c")]);
    frozen = false;
    await proxy.drainRecordings(3000);

    expect(recorded).toHaveLength(3);
    const starts = recorded.map((t) => t.requestStartedMs!).sort((a, b) => a - b);
    for (const s of starts) {
      expect(Math.floor(s)).toBe(lastMs);
      expect(new Date(Math.floor(s)).toISOString().slice(0, 10)).toBe("2026-12-31");
    }
    expect(new Set(starts).size).toBe(3);
    for (const t of recorded) expect(Number.isInteger(t.latencyMs)).toBe(true);
  });
});
