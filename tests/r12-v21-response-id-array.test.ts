import { describe, expect, it } from "vitest";
import { extractResponseId } from "../src/providers/response-id.js";

/*
 * Neon round 6 V21: a buffered Gemini streamGenerateContent body (no alt=sse) is a JSON array of
 * chunks, and extractResponseId() read only objects, so the turn kept no response id although the
 * SSE form of the same response records one. The first id among the chunks is used, as the stream
 * tracker does.
 */

describe("V21: response id of a JSON-array body", () => {
  it("Gemini chunks", () => {
    const body = [{ candidates: [{ content: { parts: [{ text: "a" }] } }] }, { candidates: [{ finishReason: "STOP" }], responseId: "resp_gem_1" }];
    expect(extractResponseId(body)).toBe("resp_gem_1");
  });

  it("control: an object, an empty array and an array without ids", () => {
    expect(extractResponseId({ responseId: "r" })).toBe("r");
    expect(extractResponseId([])).toBeNull();
    expect(extractResponseId([{ candidates: [] }, 3, null])).toBeNull();
  });
});
