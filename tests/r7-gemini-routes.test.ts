import { describe, expect, it } from "vitest";
import { detectProvider } from "../src/providers/detect.js";
import { extractGeminiModel } from "../src/providers/gemini.js";
import { isGenerationEndpoint } from "../src/proxy/server.js";

/**
 * Seventh review, N14: the proxy records `/v1alpha/` and Vertex AI generation routes, also behind a
 * route prefix, but provider detection and model extraction knew only `/v1/` and `/v1beta/` at the
 * start of the path. A request authenticated with a Bearer token (Vertex AI, Gemini OAuth) has no
 * `x-goog-api-key` header to fall back on, so it was sent to the OpenAI upstream; with the header
 * the model was "gemini-unknown" and every turn unpriced.
 */

const bearer = { authorization: "Bearer token" };
const VERTEX = "/v1/projects/my-project/locations/us-central1/publishers/google/models/gemini-2.5-pro";

describe("N14: every Gemini generation route the proxy records is detected as Gemini", () => {
  const routes = [
    "/v1/models/gemini-4-neon:generateContent",
    "/v1beta/models/gemini-2.5-pro:streamGenerateContent",
    "/v1alpha/models/gemini-4-neon:generateContent",
    "/v1alpha/models/gemini-4-neon:streamGenerateContent",
    `${VERTEX}:generateContent`,
    `${VERTEX}:streamGenerateContent`,
    "/v1beta/projects/p/locations/global/publishers/google/models/gemini-4-neon:generateContent",
  ];

  for (const route of routes) {
    it(`${route} under Bearer auth`, () => {
      // The route is one the proxy records as a Gemini generation.
      expect(isGenerationEndpoint("gemini", route)).toBe(true);
      expect(detectProvider(route, bearer, false)).toBe("gemini");
      expect(detectProvider(`${route}?alt=sse`, bearer, false)).toBe("gemini");
      // A local upstream setting does not turn a Gemini route into a local OpenAI one.
      expect(detectProvider(route, bearer, true)).toBe("gemini");
    });
  }

  it("behind a route prefix, where the path does not start with the API version", () => {
    for (const route of routes) {
      expect(isGenerationEndpoint("gemini", `/gemini${route}`, "/gemini")).toBe(true);
      expect(detectProvider(`/gemini${route}`, bearer, false)).toBe("gemini");
      expect(detectProvider(`/team/gemini${route}?alt=sse`, bearer, false)).toBe("gemini");
    }
  });

  it("other routes keep their provider", () => {
    expect(detectProvider("/v1/chat/completions", bearer, false)).toBe("openai");
    expect(detectProvider("/v1/responses", bearer, false)).toBe("openai");
    expect(detectProvider("/v1/models", bearer, false)).toBe("openai");
    expect(detectProvider("/v1/chat/completions", bearer, true)).toBe("local-openai");
    expect(detectProvider("/v1/messages", bearer, false)).toBe("anthropic");
    // Another publisher's model on Vertex AI is not a Gemini generation.
    expect(detectProvider("/v1/projects/p/locations/l/publishers/anthropic/models/claude-sonnet-4-5:rawPredict", bearer, false)).toBe("openai");
    // Not an API version segment.
    expect(detectProvider("/xv1/models/gemini-4-neon:generateContent", bearer, false)).toBe("openai");
  });
});

describe("N14: the model is read from every Gemini generation route", () => {
  it("v1alpha, Vertex AI and prefixed paths name their model", () => {
    expect(extractGeminiModel("/v1alpha/models/gemini-4-neon:generateContent")).toBe("gemini-4-neon");
    expect(extractGeminiModel(`${VERTEX}:streamGenerateContent?alt=sse`)).toBe("gemini-2.5-pro");
    expect(extractGeminiModel("/v1beta/projects/p/locations/global/publishers/google/models/gemini-4-neon:generateContent")).toBe("gemini-4-neon");
    expect(extractGeminiModel(`/gemini${VERTEX}:generateContent`)).toBe("gemini-2.5-pro");
    expect(extractGeminiModel("/v1/models/gemini-4-neon:generateContent")).toBe("gemini-4-neon");
    expect(extractGeminiModel("/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse")).toBe("gemini-2.5-pro");
  });

  it("a path that names no model stays unknown, never a guess", () => {
    expect(extractGeminiModel("/v1/projects/my-project/locations/us-central1/publishers/google")).toBe("gemini-unknown");
    expect(extractGeminiModel("/v1/projects/p/locations/l/publishers/anthropic/models/claude-sonnet-4-5:rawPredict")).toBe("gemini-unknown");
    expect(extractGeminiModel("/v1/chat/completions")).toBe("gemini-unknown");
  });
});
