import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/**
 * Neon U13 (residual of T14): the system walk ends at the first block that cannot be compared, so a
 * malformed later block in the baseline never costs the pin on an earlier one. A duplicate "type"
 * in a later Anthropic part, or a duplicate "role" in a later Chat message, threw before the walk
 * could stop, and the whole pin was dropped; and a Chat message whose parts ended on a non-text
 * part did not stop the walk over the next messages.
 */

const PINNED = "pinned volatile system timestamp to baseline";
const heal = (provider: "anthropic" | "openai", baseline: string, current: string) =>
  healRequestPayload(provider, Buffer.from(current, "utf8"), { sortTools: false, healTimestamps: true, baselineBody: baseline });

describe("U13: a malformed later baseline block keeps the earlier pin", () => {
  it("Anthropic: a duplicate type in system[1] of the baseline", () => {
    const base = '{"model":"claude-sonnet-4-5","system":[{"type":"text","text":"Current time: 09:00"},{"type":"text","type":"text","text":"b"}],"messages":[{"role":"user","content":"hi"}]}';
    const curr = '{"model":"claude-sonnet-4-5","system":[{"type":"text","text":"Current time: 10:00"}],"messages":[{"role":"user","content":"hi"}]}';
    const res = heal("anthropic", base, curr);
    expect(res.changes).toEqual([PINNED]);
    expect(res.body.toString("utf8")).toContain("Current time: 09:00");
  });

  it("OpenAI Chat: a non-text part ends the walk, and a duplicate role in the next message is never read", () => {
    const base = '{"model":"gpt-5","messages":[{"role":"system","content":[{"type":"text","text":"Current time: 09:00"},{"type":"image_url","image_url":{"url":"u"}}]},{"role":"system","role":"system","content":"b"},{"role":"user","content":"hi"}]}';
    const curr = '{"model":"gpt-5","messages":[{"role":"system","content":[{"type":"text","text":"Current time: 10:00"}]},{"role":"user","content":"hi"}]}';
    const res = heal("openai", base, curr);
    expect(res.changes).toEqual([PINNED]);
    expect(res.body.toString("utf8")).toContain("Current time: 09:00");
  });

  it("OpenAI Chat: a duplicate role in a later baseline message", () => {
    const base = '{"model":"gpt-5","messages":[{"role":"system","content":"Current time: 09:00"},{"role":"system","role":"developer","content":"b"},{"role":"user","content":"hi"}]}';
    const curr = '{"model":"gpt-5","messages":[{"role":"system","content":"Current time: 10:00"},{"role":"user","content":"hi"}]}';
    expect(heal("openai", base, curr).changes).toEqual([PINNED]);
  });

  it("control: a duplicate key in the first block still gives no pin", () => {
    const base = '{"model":"claude-sonnet-4-5","system":[{"type":"text","type":"text","text":"Current time: 09:00"}],"messages":[{"role":"user","content":"hi"}]}';
    const curr = '{"model":"claude-sonnet-4-5","system":[{"type":"text","text":"Current time: 10:00"}],"messages":[{"role":"user","content":"hi"}]}';
    expect(heal("anthropic", base, curr).changes).toEqual([]);
  });
});
