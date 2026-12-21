import { afterEach, describe, expect, it } from "vitest";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import { buildSessionReport, formatNotBreakLines } from "../src/cli.js";
import { closeServer, readBody, startMockUpstream } from "./helpers/http.js";

/*
 * Astra round 9 B04: the text report described every incomplete generation as a "provider error
 * or unfinished stream". A buffered reply whose generation has not finished (a Responses object
 * with `status: "queued"`) is a complete HTTP exchange, not a stream. The line now says
 * "provider error or unfinished generation".
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function sessionWith(reply: unknown): Promise<string[]> {
  const upstream = await startMockUpstream(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(reply));
  });
  cleanups.push(() => closeServer(upstream.server));
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s-b04", upstreamOpenAi: upstream.url });
  cleanups.push(() => proxy.close());
  const res = await fetch(`${proxy.url}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5", input: "hi" }),
  });
  await res.text();
  await proxy.drainRecordings(3000);
  return formatNotBreakLines(buildSessionReport(store, "s-b04")!);
}

describe("B04: the incomplete-generation line fits a buffered reply", () => {
  it("a buffered queued Responses reply is a provider error or unfinished generation", async () => {
    const lines = await sessionWith({ id: "resp_1", object: "response", status: "queued", output: [], usage: { input_tokens: 10, output_tokens: 0 } });
    expect(lines).toContain("  1 incomplete generation (provider error or unfinished generation; usage can be partial, not counted as breaks)");
    expect(lines.join("\n")).not.toContain("unfinished stream");
  });

  it("control: a completed buffered reply adds no such line", async () => {
    const lines = await sessionWith({ id: "resp_1", object: "response", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 1 } });
    expect(lines.join("\n")).not.toContain("incomplete generation");
  });
});
