import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/**
 * Neon T14. (1) OpenAI Chat's deprecated `functions` entries have no `strict` member (only tools'
 * function definitions do), so a request carrying one is not healed. (2) The walk over a list of
 * system text parts ends at the first part that offers no text to compare: a later part is never
 * read, so a malformed one there cannot cost the pin on an earlier part.
 */

const PINNED = "pinned volatile system timestamp to baseline";

describe("T14: legacy functions", () => {
  it("strict is an unsupported member there", () => {
    const body = JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "hi" }], functions: [{ name: "lookup", strict: true }] });
    const res = healRequestPayload("openai", Buffer.from(body, "utf8"), { sortTools: true, cacheKey: "k" });
    expect(res.changes).toEqual([]);
    expect(res.skipped).toBe("functions[0] has an unsupported member");
  });

  it("control: name, description and parameters are accepted, and tools keep strict", () => {
    const body = JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "hi" }], functions: [{ name: "lookup", description: "d", parameters: {} }] });
    expect(healRequestPayload("openai", Buffer.from(body, "utf8"), { sortTools: true, cacheKey: "k" }).skipped).toBeUndefined();
    const tools = JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "lookup", strict: true } }] });
    expect(healRequestPayload("openai", Buffer.from(tools, "utf8"), { sortTools: true, cacheKey: "k" }).skipped).toBeUndefined();
  });
});

describe("T14: the parts walk stops at the first part without text", () => {
  it("a later malformed part does not cost the pin on the first", () => {
    // parts[1] is not text, parts[2] repeats its "type" key: a reader that went on would throw.
    const baseline = '{"model":"claude-sonnet-4-5","system":[{"type":"text","text":"Current time: 09:00"},{"type":"image","source":{}},{"type":"text","type":"text","text":"b"}],"messages":[{"role":"user","content":"hi"}]}';
    const current = JSON.stringify({ model: "claude-sonnet-4-5", system: [{ type: "text", text: "Current time: 10:00" }], messages: [{ role: "user", content: "hi" }] });
    const res = healRequestPayload("anthropic", Buffer.from(current, "utf8"), { sortTools: false, healTimestamps: true, baselineBody: baseline });
    expect(res.changes).toEqual([PINNED]);
  });
});
