import { afterEach, describe, expect, it, vi } from "vitest";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import { closeServer, readBody, startMockUpstream } from "./helpers/http.js";

/**
 * Neon T09 (proxy side): a Gemini request names its model in the URL, so a model switch is checked
 * against the baseline turn's recorded model: no pin across it.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function setup(flags: Record<string, unknown>, response: string) {
  const seen: Buffer[] = [];
  const upstream = await startMockUpstream(async (req, res) => {
    seen.push(await readBody(req));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(response);
  });
  cleanups.push(() => closeServer(upstream.server));
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
  const proxy = await createProxyServer({
    store, port: 0, heal: false, defaultSessionId: "s", upstreamOpenAi: upstream.url, upstreamGemini: upstream.url, ...flags,
  });
  cleanups.push(() => proxy.close({ drainTimeoutMs: 500 }));
  return { proxy, store, seen };
}

describe("T09: no Gemini pin across a model switch", () => {
  const OK = (model: string) =>
    JSON.stringify({
      candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1, totalTokenCount: 11, cachedContentTokenCount: 0 },
      modelVersion: model,
    });
  const body = (clock: string, turns: number) =>
    JSON.stringify({
      systemInstruction: { parts: [{ text: `Current time: ${clock}` }] },
      contents: Array.from({ length: turns }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: i === 0 ? "Fix login." : `step ${i}` }] })),
    });

  async function run(firstModel: string, secondModel: string) {
    const { proxy, seen } = await setup({ healTimestamps: true }, OK(firstModel));
    const post = async (model: string, b: string) => {
      const r = await fetch(`${proxy.url}/v1beta/models/${model}:generateContent`, { method: "POST", headers: { "content-type": "application/json" }, body: b });
      await r.text();
    };
    await post(firstModel, body("09:00", 1));
    await post(secondModel, body("10:00", 3));
    return JSON.parse(seen[1].toString("utf8")) as { systemInstruction: { parts: Array<{ text: string }> } };
  }

  it("another model: the clock is forwarded as sent", async () => {
    expect((await run("gemini-2.5-flash", "gemini-2.5-pro")).systemInstruction.parts[0].text).toBe("Current time: 10:00");
  });

  it("control: the same model is pinned", async () => {
    expect((await run("gemini-2.5-pro", "gemini-2.5-pro")).systemInstruction.parts[0].text).toBe("Current time: 09:00");
  });
});
