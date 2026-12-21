import { describe, expect, it } from "vitest";
import { requestProvider } from "../src/proxy/server.js";

/*
 * Neon round 3 S15: a Vertex AI location path with nothing after the location
 * (`GET /v1/projects/<p>/locations/<l>`, with or without a trailing slash) or the location list
 * itself (`/v1/projects/<p>/locations`) did not match Google's own routes, fell through to OpenAI,
 * and a Google OAuth Bearer token went to the OpenAI upstream. Every path under
 * `/v1/projects/<p>/locations` is now Google's.
 */

const bearer = { authorization: "Bearer google-oauth-token" };
const opts = { routePrefix: undefined, upstreamLocal: undefined };

describe("S15: bare Vertex AI location paths are Google's", () => {
  it.each([
    "/v1/projects/my-proj/locations/us-central1",
    "/v1/projects/my-proj/locations/us-central1/",
    "/v1/projects/my-proj/locations",
    "/v1/projects/my-proj/locations/",
  ])("GET %s goes to Gemini", (path) => {
    expect(requestProvider("GET", path, bearer, opts)).toBe("gemini");
  });

  it("behind a route prefix too", () => {
    expect(requestProvider("GET", "/gw/v1/projects/p/locations/global", bearer, { routePrefix: "/gw", upstreamLocal: undefined })).toBe("gemini");
  });

  it("control: deeper Vertex paths stay Google's", () => {
    expect(requestProvider("POST", "/v1/projects/p/locations/l/publishers/google/models/m:generateContent", bearer, opts)).toBe("gemini");
  });

  it("control: other /v1 paths are decided as before", () => {
    expect(requestProvider("POST", "/v1/chat/completions", bearer, opts)).toBe("openai");
    expect(requestProvider("GET", "/v1/projects", bearer, opts)).toBe("openai");
    expect(requestProvider("GET", "/v1/projectsx/p/locations/l", bearer, opts)).toBe("openai");
    expect(requestProvider("GET", "/v1/organization/projects/p", bearer, opts)).toBe("openai");
  });
});
