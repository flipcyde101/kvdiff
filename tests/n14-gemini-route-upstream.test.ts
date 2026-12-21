import { afterEach, describe, expect, it } from "vitest";
import { createProxyServer, isGenerationEndpoint, requestProvider } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";
import type { TurnRecord } from "../src/types.js";
import { closeServer, readBody, startMockUpstream } from "./helpers/http.js";

/*
 * N14, the proxy's side. Which upstream a request goes to was decided from the raw path and the
 * headers alone. A Gemini generation request that authenticates with `Authorization: Bearer`
 * (Vertex AI, OAuth) carries no `x-goog-api-key`, so behind a `--route-prefix`, on `/v1alpha/` or
 * on a Vertex AI path it was taken for OpenAI: the request, and the Google token with it, went to
 * the OpenAI upstream, and nothing was recorded as Gemini. The route table that already
 * recognises these as Gemini generation routes now decides.
 */
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

interface Seen {
  path: string;
  authorization: string | undefined;
}

async function setup(routePrefix?: string) {
  const seen = { gemini: [] as Seen[], openai: [] as Seen[], anthropic: [] as Seen[] };
  const upstreamFor = async (name: keyof typeof seen, reply: unknown) => {
    const upstream = await startMockUpstream(async (req, res) => {
      await readBody(req);
      seen[name].push({ path: req.url ?? "", authorization: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
    cleanups.push(() => closeServer(upstream.server));
    return upstream.url;
  };
  const upstreamGemini = await upstreamFor("gemini", {
    candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 0, candidatesTokenCount: 2, totalTokenCount: 102 },
  });
  const upstreamOpenAi = await upstreamFor("openai", {
    id: "chatcmpl-1",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 } },
  });
  const upstreamAnthropic = await upstreamFor("anthropic", {
    type: "message",
    stop_reason: "end_turn",
    usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 2 },
  });
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  const recorded: TurnRecord[] = [];
  const proxy = await createProxyServer({
    store,
    port: 0,
    heal: false,
    defaultSessionId: "s-n14",
    upstreamGemini,
    upstreamOpenAi,
    upstreamAnthropic,
    routePrefix,
    onTurnRecorded: (t) => recorded.push(t),
  });
  cleanups.push(() => proxy.close());
  const post = async (path: string, body: unknown, headers: Record<string, string> = { authorization: "Bearer google-oauth-token" }) => {
    const res = await fetch(`${proxy.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    await res.text();
    await proxy.drainRecordings(3000);
    return res.status;
  };
  const request = async (method: string, path: string, headers: Record<string, string>) => {
    const res = await fetch(`${proxy.url}${path}`, { method, headers });
    await res.text();
    await proxy.drainRecordings(3000);
    return res.status;
  };
  return { seen, recorded, post, request };
}

const GEMINI_BODY = { contents: [{ role: "user", parts: [{ text: "hi" }] }] };
const CHAT_BODY = { model: "gpt-5", messages: [{ role: "user", content: "hi" }] };

describe("N14: a Gemini generation route goes to the Gemini upstream, whatever the credential header", () => {
  const routes: Array<[string, string | undefined, string]> = [
    ["behind a route prefix (v1beta)", "/gw", "/gw/v1beta/models/gemini-2.5-pro:generateContent"],
    ["behind a route prefix (stream route)", "/gw", "/gw/v1/models/gemini-2.5-flash:streamGenerateContent"],
    ["v1alpha", undefined, "/v1alpha/models/gemini-2.5-pro:generateContent"],
    ["a Vertex AI path", undefined, "/v1/projects/p1/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent"],
    ["a Vertex AI path on its own beta version (v1beta1)", undefined, "/v1beta1/projects/p1/locations/us-central1/publishers/google/models/gemini-2.5-pro:streamGenerateContent"],
    ["a Vertex AI path behind a route prefix", "/gw", "/gw/v1beta1/projects/p1/locations/global/publishers/google/models/gemini-2.5-pro:generateContent"],
  ];
  for (const [name, prefix, path] of routes) {
    it(`${name}, with a Bearer token`, async () => {
      const { seen, recorded, post } = await setup(prefix);
      expect(await post(path, GEMINI_BODY)).toBe(200);
      // The Google token never reaches another provider's upstream.
      expect(seen.openai).toEqual([]);
      expect(seen.anthropic).toEqual([]);
      expect(seen.gemini).toEqual([{ path, authorization: "Bearer google-oauth-token" }]);
      expect(recorded.map((t) => [t.provider, t.endpoint])).toEqual([["gemini", path]]);
    });
  }

  it("the route decides even beside another provider's header", async () => {
    const { seen, recorded, post } = await setup();
    const path = "/v1alpha/models/gemini-2.5-pro:generateContent";
    expect(await post(path, GEMINI_BODY, { authorization: "Bearer google-oauth-token", "anthropic-version": "2023-06-01" })).toBe(200);
    expect(seen.anthropic).toEqual([]);
    expect(seen.gemini.map((s) => s.path)).toEqual([path]);
    expect(recorded.map((t) => t.provider)).toEqual(["gemini"]);
  });
});

describe("N14: a Google request that is not a generation route keeps its token with Google too", () => {
  const passthrough = [
    "/v1beta/models/gemini-2.5-pro:countTokens",
    "/v1/projects/p1/locations/us-central1/publishers/google/models/gemini-2.5-pro:countTokens",
    // Claude on Vertex AI: not recorded, but a Google Cloud token all the same.
    "/v1/projects/p1/locations/us-east5/publishers/anthropic/models/claude-sonnet-4-5:streamRawPredict",
    "/v1beta1/projects/p1/locations/us-central1/endpoints/123:generateContent",
  ];
  for (const path of passthrough) {
    it(path, async () => {
      const { seen, recorded, post } = await setup();
      expect(await post(path, GEMINI_BODY)).toBe(200);
      expect(seen.openai).toEqual([]);
      expect(seen.gemini).toEqual([{ path, authorization: "Bearer google-oauth-token" }]);
      expect(recorded).toEqual([]);
    });
  }

  it("the shapes are Google's alone: everything else is decided as before", () => {
    const bearer = { authorization: "Bearer t" };
    const provider = (path: string, headers: Record<string, string> = bearer, opts: { routePrefix?: string; upstreamLocal?: string } = {}, method = "POST") =>
      requestProvider(method, path, headers, opts);
    for (const path of [
      "/v1/models", // both OpenAI and Gemini list models here: the header decides
      "/v1/models/gpt-5",
      "/v1/chat/completions",
      "/v1/responses/resp_1/cancel",
      "/v1/organization/projects/proj_1/api_keys",
    ]) {
      expect(provider(path), path).toBe("openai");
    }
    expect(provider("/v1/models", { "x-goog-api-key": "k" })).toBe("gemini");
    expect(provider("/v1/models/claude:countTokens", { "anthropic-version": "2023-06-01" })).toBe("gemini");
    expect(provider("/v1/messages/count_tokens", { "x-api-key": "k" })).toBe("anthropic");
    expect(provider("/v1/chat/completions", bearer, { upstreamLocal: "http://127.0.0.1:8080" })).toBe("local-openai");
    expect(provider("/v1beta/models/gemini-2.5-pro:generateContent", bearer, { upstreamLocal: "http://127.0.0.1:8080" })).toBe("gemini");
    // `/v1/` is shared with the OpenAI-compatible APIs, where GET and DELETE /v1/models/<id> name a
    // model, and a model id can look like a method call (`llama3:latest`). Google's are POST.
    const local = { upstreamLocal: "http://127.0.0.1:11434" };
    expect(provider("/v1/models/llama3:latest", bearer, local, "GET")).toBe("local-openai");
    expect(provider("/v1/models/mistral:instruct", bearer, {}, "GET")).toBe("openai");
    expect(provider("/v1/models/custom:tuned", bearer, {}, "DELETE")).toBe("openai");
    expect(provider("/gw/v1/models/llama3:latest", bearer, { routePrefix: "/gw" }, "GET")).toBe("openai");
    expect(provider("/v1/models/gemini-2.5-pro:countTokens", bearer, local, "POST")).toBe("gemini");
    expect(provider("/v1/models/gemini-2.5-pro:countTokens", { "x-goog-api-key": "k" }, {}, "GET")).toBe("gemini");
    // The other versions are Google's alone, whatever the method.
    expect(provider("/v1beta/models/gemini-2.5-pro:countTokens", bearer, local, "GET")).toBe("gemini");
    expect(provider("/v1alpha/models/gemini-2.5-pro:embedContent", bearer, {}, "GET")).toBe("gemini");
    // The Vertex AI beta version is a generation route as well.
    expect(isGenerationEndpoint("gemini", "/v1beta1/projects/p/locations/l/publishers/google/models/m:generateContent")).toBe(true);
    expect(isGenerationEndpoint("gemini", "/v1beta1/projects/p/locations/l/publishers/anthropic/models/m:rawPredict")).toBe(false);
  });
});

describe("N14: a model id that looks like a Google method call is not one", () => {
  for (const [method, path] of [
    ["GET", "/v1/models/llama3:latest"],
    ["GET", "/v1/models/mistral:instruct"],
    ["DELETE", "/v1/models/custom:tuned"],
  ]) {
    it(`${method} ${path} stays with the OpenAI-compatible upstream, key included`, async () => {
      const { seen, recorded, request } = await setup();
      expect(await request(method, path, { authorization: "Bearer sk-openai-compatible" })).toBe(200);
      // The key of an OpenAI-compatible server never goes to Google.
      expect(seen.gemini).toEqual([]);
      expect(seen.anthropic).toEqual([]);
      expect(seen.openai).toEqual([{ path, authorization: "Bearer sk-openai-compatible" }]);
      expect(recorded).toEqual([]);
    });
  }
});

describe("N14: the other providers' routes behind a route prefix", () => {
  it("an Anthropic Messages request without the anthropic-version header", async () => {
    const { seen, recorded, post } = await setup("/gw");
    expect(await post("/gw/v1/messages", { model: "claude-sonnet-4-5", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }, { "x-api-key": "k" })).toBe(200);
    expect(seen.openai).toEqual([]);
    expect(seen.anthropic.map((s) => s.path)).toEqual(["/gw/v1/messages"]);
    expect(recorded.map((t) => t.provider)).toEqual(["anthropic"]);
  });

  it("control: an OpenAI request still goes to the OpenAI upstream", async () => {
    const { seen, recorded, post } = await setup("/gw");
    expect(await post("/gw/v1/chat/completions", CHAT_BODY, { authorization: "Bearer sk-test" })).toBe(200);
    expect(seen.gemini).toEqual([]);
    expect(seen.openai).toEqual([{ path: "/gw/v1/chat/completions", authorization: "Bearer sk-test" }]);
    expect(recorded.map((t) => t.provider)).toEqual(["openai"]);
  });

  it("control: a Gemini route under another prefix than the configured one is not recorded as one", async () => {
    const { recorded, post } = await setup("/gw");
    expect(await post("/other/v1beta/models/gemini-2.5-pro:generateContent", GEMINI_BODY)).toBe(200);
    // Generation routes are matched whole (M2): only the configured prefix may stand in front of
    // one. Which upstream such a request is forwarded to is detectProvider's decision.
    expect(recorded).toEqual([]);
  });
});

/*
 * Neon R01 (routing): a Google OAuth client calls more than model methods. `/v1beta`, `/v1beta1`
 * and `/v1alpha` are Google's own API versions, so every path under them is Google's, whatever
 * the method: cached contents, files, model listings, Gemini's OpenAI-compatible surface and
 * Vertex AI resources on v1alpha. Before, those missed the Google-only route and went, Bearer token
 * included, to the OpenAI upstream.
 */
describe("R01: a path under a Google-only API version never reaches another upstream", () => {
  const googleOnly: Array<[string, string]> = [
    ["POST", "/v1beta/cachedContents"],
    ["GET", "/v1beta/models"],
    ["POST", "/v1beta/files"],
    ["GET", "/v1beta1/projects/p1/locations/us-central1/endpoints"],
    ["POST", "/v1alpha/projects/p1/locations/us-central1/cachedContents"],
    ["POST", "/v1beta/openai/chat/completions"],
    ["GET", "/v1beta"],
  ];
  for (const [method, path] of googleOnly) {
    it(`${method} ${path} goes to the Gemini upstream with its token`, async () => {
      const { seen, recorded, request } = await setup();
      expect(await request(method, path, { authorization: "Bearer google-oauth-token" })).toBe(200);
      expect(seen.openai).toEqual([]);
      expect(seen.anthropic).toEqual([]);
      expect(seen.gemini).toEqual([{ path, authorization: "Bearer google-oauth-token" }]);
      // Not a generation route: forwarded, not recorded.
      expect(recorded).toEqual([]);
    });
  }

  it("the route prefix is removed before the version is read", async () => {
    const { seen, request } = await setup("/gw");
    expect(await request("POST", "/gw/v1beta/cachedContents", { authorization: "Bearer google-oauth-token" })).toBe(200);
    expect(seen.openai).toEqual([]);
    expect(seen.gemini.map((s) => s.path)).toEqual(["/gw/v1beta/cachedContents"]);
  });

  it("requestProvider: Google's versions are Google's; a lookalike word is not", () => {
    const bearer = { authorization: "Bearer t" };
    for (const path of ["/v1beta/cachedContents", "/v1alpha/files", "/v1beta1/projects/p/locations/l/x", "/v1beta/openai/models"]) {
      expect(requestProvider("GET", path, bearer, {}), path).toBe("gemini");
      expect(requestProvider("POST", path, bearer, { upstreamLocal: "http://127.0.0.1:8080" }), path).toBe("gemini");
    }
    expect(requestProvider("GET", "/v1betamax/models", bearer, {})).toBe("openai");
    expect(requestProvider("GET", "/v1/beta/models", bearer, {})).toBe("openai");
  });

  it("a GET of an OpenAI-compatible model id shaped like a generation route stays with that upstream", async () => {
    // On `/v1/`, which OpenAI-compatible APIs share, only a POST is Google's method call.
    expect(requestProvider("GET", "/v1/models/tuned:generateContent", { authorization: "Bearer t" }, {})).toBe("openai");
    expect(requestProvider("GET", "/v1/models/tuned:generateContent", { authorization: "Bearer t" }, { upstreamLocal: "http://127.0.0.1:8080" })).toBe("local-openai");
    expect(requestProvider("POST", "/v1/models/gemini-2.5-pro:generateContent", { authorization: "Bearer t" }, {})).toBe("gemini");
    const { seen, request } = await setup();
    expect(await request("GET", "/v1/models/tuned:generateContent", { authorization: "Bearer sk-openai-compatible" })).toBe(200);
    expect(seen.gemini).toEqual([]);
    expect(seen.openai.map((s) => s.path)).toEqual(["/v1/models/tuned:generateContent"]);
  });
});
