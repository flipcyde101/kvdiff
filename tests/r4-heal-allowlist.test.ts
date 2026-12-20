import { describe, expect, it } from "vitest";
import { HEAL_SKIPPED_PREFIX, healRequestPayload, type HealOperation } from "../src/heal/canonicalize.js";

/*
 * H8 (round 4): --heal changes a request only when every field it touches, and the containers
 * around them, match the known schema of the operation. Anything else is forwarded byte-for-byte
 * and the result says why healing was skipped.
 */

const tsOpts = (baselineBody: string) => ({ healTimestamps: true, baselineBody });

function expectUntouched(res: { body: Buffer; changes: string[]; skipped?: string }, body: string, label: string) {
  expect(res.body.toString("utf8"), label).toBe(body);
  expect(res.changes, label).toEqual([]);
  expect(res.skipped, label).toMatch(/\S/);
  expect(HEAL_SKIPPED_PREFIX + res.skipped).toMatch(/^heal skipped: /);
}

describe("H8: unsupported message contents block every transformation", () => {
  const tools = '"tools":[{"type":"function","function":{"name":"z"}},{"type":"function","function":{"name":"a"}}]';

  it("a chat message whose content is not a string, null or typed parts is never healed (review example)", () => {
    const body = `{"model":"m","messages":[{"role":"user","content":7}],${tools}}`;
    const res = healRequestPayload("openai", Buffer.from(body), { operation: "openai.chat", cacheKey: "k" });
    expectUntouched(res, body, "content 7");
  });

  it("covers each operation's message container", () => {
    const cases: Array<["anthropic" | "openai" | "gemini", HealOperation, string]> = [
      ["openai", "openai.chat", `{"model":"m","messages":[{"role":"user","content":[7]}],${tools}}`],
      ["openai", "openai.chat", `{"model":"m","messages":[{"role":"user","content":[{"text":"no type"}]}],${tools}}`],
      ["openai", "openai.chat", `{"model":"m","messages":[{"role":"wizard","content":"x"}],${tools}}`],
      ["openai", "openai.chat", `{"model":"m","messages":[{"role":"user"}],${tools}}`],
      ["openai", "openai.responses", `{"model":"m","input":[{"role":"user","content":{"x":1}}],"tools":[{"type":"function","name":"z"},{"type":"function","name":"a"}]}`],
      ["openai", "openai.responses", `{"model":"m","input":"hi","instructions":["x"],"tools":[{"type":"function","name":"z"},{"type":"function","name":"a"}]}`],
      ["anthropic", "anthropic.messages", '{"model":"c","messages":[{"role":"user","content":7}],"tools":[{"name":"z"},{"name":"a"}]}'],
      ["anthropic", "anthropic.messages", '{"model":"c","messages":[{"role":"user","content":"x"}],"system":7,"tools":[{"name":"z"},{"name":"a"}]}'],
      ["anthropic", "anthropic.messages", '{"model":"c","messages":[{"role":"user","content":"x"}],"system":[{"type":"text","text":3}],"tools":[{"name":"z"},{"name":"a"}]}'],
      ["gemini", "gemini.generateContent", '{"contents":[{"role":"user","parts":"x"}],"tools":[{"functionDeclarations":[{"name":"z"},{"name":"a"}]}]}'],
      ["gemini", "gemini.generateContent", '{"contents":[{"role":"user","parts":[{"text":"x"}]}],"systemInstruction":"x","tools":[{"functionDeclarations":[{"name":"z"},{"name":"a"}]}]}'],
    ];
    for (const [provider, operation, body] of cases) {
      const res = healRequestPayload(provider, Buffer.from(body), { operation, cacheKey: provider === "openai" ? "k" : undefined });
      expectUntouched(res, body, body);
    }
  });
});

describe("H8: malformed tools stop timestamp pinning and key injection too", () => {
  it("a tools array with a non-object or nameless function tool blocks all healing flags", () => {
    const mk = (clock: string, toolsJson: string) =>
      `{"model":"m","messages":[{"role":"system","content":"Current time: ${clock}"},{"role":"user","content":"hi"}],"tools":${toolsJson}}`;
    for (const toolsJson of [
      '[{"type":"function","function":{"name":"z"}},"oops"]',
      '[{"type":"function","function":{"name":"z"}},{"type":"function","function":{}}]',
      '[{"type":"function","function":{"name":"z"}},{"function":{"name":"a"}}]',
      '{"not":"an array"}',
    ]) {
      const body = mk("09:05", toolsJson);
      const res = healRequestPayload("openai", Buffer.from(body), {
        operation: "openai.chat",
        sortTools: true,
        cacheKey: "k",
        ...tsOpts(mk("09:00", toolsJson)),
      });
      expectUntouched(res, body, toolsJson);
    }
  });

  it("an Anthropic tool without a name blocks timestamp pinning", () => {
    const mk = (clock: string) =>
      `{"model":"c","system":"Current time: ${clock}","messages":[{"role":"user","content":"hi"}],"tools":[{"name":"z"},{"description":"no name"}]}`;
    const res = healRequestPayload("anthropic", Buffer.from(mk("09:05")), tsOpts(mk("09:00")));
    expectUntouched(res, mk("09:05"), "nameless anthropic tool");
  });

  it("a mixed-validity Gemini declaration group stops sorting of every other group", () => {
    const body =
      '{"contents":[{"role":"user","parts":[{"text":"x"}]}],"tools":[{"functionDeclarations":[{"name":"z"},{"name":"a"}]},{"functionDeclarations":[{"name":"q"},{"description":"no name"}]}]}';
    const res = healRequestPayload("gemini", Buffer.from(body));
    expectUntouched(res, body, "mixed gemini groups");
    const notArray = '{"contents":[],"tools":[{"functionDeclarations":[{"name":"z"},{"name":"a"}]},{"functionDeclarations":{"name":"q"}}]}';
    expectUntouched(healRequestPayload("gemini", Buffer.from(notArray)), notArray, "declarations not an array");
  });
});

describe("H8: known shapes still heal", () => {
  it("valid built-in tools keep the list as sent but do not block other healing", () => {
    const mk = (clock: string) =>
      `{"model":"m","instructions":"Current time: ${clock}","input":"hi","tools":[{"type":"web_search"},{"type":"function","name":"a"}]}`;
    const res = healRequestPayload("openai", Buffer.from(mk("09:05")), { operation: "openai.responses", ...tsOpts(mk("09:00")) });
    expect(res.body.toString("utf8")).toBe(mk("09:00"));
    expect(res.skipped).toBeUndefined();
  });

  it("assistant tool-call messages with null content and typed content parts are supported", () => {
    const body =
      '{"model":"m","messages":[{"role":"user","content":[{"type":"text","text":"hi"}]},{"role":"assistant","content":null,"tool_calls":[{"id":"c","type":"function","function":{"name":"a","arguments":"{}"}}]},{"role":"tool","tool_call_id":"c","content":"ok"}],"tools":[{"type":"function","function":{"name":"z"}},{"type":"function","function":{"name":"a"}}]}';
    const res = healRequestPayload("openai", Buffer.from(body), { operation: "openai.chat" });
    expect(res.changes).toEqual(["reordered 2 tool definitions by name"]);
  });

  it("an unsupported operation says why nothing was healed", () => {
    const body = '{"model":"m","prompt":"x"}';
    const res = healRequestPayload("openai", Buffer.from(body), { operation: "openai.completions", cacheKey: "k" });
    expectUntouched(res, body, "legacy completions");
  });
});

describe("H8: the turn records why healing was skipped", () => {
  it("a malformed request is forwarded byte-for-byte and its turn names the reason", async () => {
    const http = await import("node:http");
    const { KvStore } = await import("../src/store.js");
    const { createProxyServer } = await import("../src/proxy/server.js");
    const seen: Buffer[] = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        seen.push(Buffer.concat(chunks));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "c1", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 1 } }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const addr = upstream.address() as { port: number };
    const store = new KvStore(":memory:");
    const proxy = await createProxyServer({ store, port: 0, heal: true, healCacheKey: true, defaultSessionId: "s-h8", upstreamOpenAi: `http://127.0.0.1:${addr.port}` });
    try {
      const body = '{"model":"gpt-5","messages":[{"role":"user","content":7}],"tools":[{"type":"function","function":{"name":"z"}},{"type":"function","function":{"name":"a"}}]}';
      const r = await fetch(`${proxy.url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body });
      await r.text();
      await proxy.drainRecordings(3000);
      expect(seen[0].toString("utf8")).toBe(body);
      const turns = store.getSessionTurns("s-h8");
      expect(turns).toHaveLength(1);
      expect(turns[0].healed).toBe(false);
      expect(turns[0].healChanges).toEqual(["heal skipped: messages[0].content is not a string or a list of typed parts"]);
    } finally {
      await proxy.close({ drainTimeoutMs: 1000 });
      store.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});
