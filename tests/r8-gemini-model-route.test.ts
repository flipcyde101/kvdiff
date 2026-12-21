import { describe, expect, it } from "vitest";
import { extractGeminiModel, isGeminiGenerationPath } from "../src/providers/gemini.js";
import { detectProvider } from "../src/providers/detect.js";

/**
 * Eighth review: Neon R01 (Vertex AI `/v1beta1/` gave `gemini-unknown`) and Astra B8-02 (the model
 * extractor and the generation detector used different matchers, so a route prefix that itself
 * looked like a model route named the wrong model, and `:generateContentPreview` passed as a
 * generation method).
 */
describe("Gemini model extraction and generation routes", () => {
  it("R01: Vertex AI v1beta1 routes name their model", () => {
    const route = "/v1beta1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent";
    expect(extractGeminiModel(route)).toBe("gemini-2.5-flash");
    expect(isGeminiGenerationPath(route)).toBe(true);
    expect(detectProvider(route, { authorization: "Bearer x" }, false)).toBe("gemini");
  });

  it("B8-02: the model is the one the generation method is called on, not a prefix's", () => {
    const route = "/gateway/v1alpha/models/alias/v1beta/models/gemini-2.5-flash:generateContent";
    expect(isGeminiGenerationPath(route)).toBe(true);
    expect(extractGeminiModel(route)).toBe("gemini-2.5-flash");
    expect(extractGeminiModel(`${route.replace(":generateContent", ":streamGenerateContent")}?alt=sse`)).toBe("gemini-2.5-flash");
  });

  it("B8-02: only the supported methods, ending the path, are generations", () => {
    expect(isGeminiGenerationPath("/v1beta/models/gemini-2.5-flash:generateContentPreview")).toBe(false);
    expect(isGeminiGenerationPath("/v1beta/models/gemini-2.5-flash:generateContent/extra")).toBe(false);
    expect(isGeminiGenerationPath("/v1beta/models/gemini-2.5-flash:countTokens")).toBe(false);
  });

  it("a model-only path still names its model", () => {
    expect(extractGeminiModel("/v1beta/models/gemini-2.5-pro")).toBe("gemini-2.5-pro");
    expect(extractGeminiModel("/v1/chat/completions")).toBe("gemini-unknown");
  });

  it("R01: a GET is never a generation, so detection leaves it to OpenAI-compatible routing", () => {
    expect(detectProvider("/v1/models/foo:generateContent", {}, false, "GET")).toBe("openai");
    expect(detectProvider("/v1/models/foo:generateContent", {}, false, "POST")).toBe("gemini");
    expect(detectProvider("/v1/models/foo:generateContent", {}, false)).toBe("gemini");
  });
});
