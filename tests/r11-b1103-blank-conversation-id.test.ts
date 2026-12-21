import { describe, expect, it } from "vitest";
import { extractConversationFingerprint } from "../src/diff/thread.js";

/**
 * Astra B11-03: a Responses `conversation` whose id is blank is not a conversation id, and is hashed
 * as the value it is, as the fingerprint's documentation says of every value that is not a valid id.
 * It used to fall back to the request's plain key, so `{"id":" ","scope":"A"}` and
 * `{"id":"","scope":"B"}` both shared the partition of a request with no conversation at all.
 */

const key = (conversation: unknown) =>
  extractConversationFingerprint("openai", Buffer.from(JSON.stringify({ model: "gpt-5", ...(conversation === undefined ? {} : { conversation }), input: "hi", prompt_cache_key: "k" }), "utf8")).explicitKey;

describe("B11-03: blank conversation ids are hashed as given", () => {
  it("never the key of a request without a conversation, and two different blank values differ", () => {
    const none = key(undefined);
    const a = key({ id: " ", scope: "A" });
    const b = key({ id: "", scope: "B" });
    for (const k of [a, b, key(""), key("   ")]) expect(k).not.toBe(none);
    expect(a).not.toBe(b);
  });

  it("control: a valid id keeps one key whatever its spelling, and malformed objects still differ", () => {
    expect(key("conv_A")).toBe(key({ id: "conv_A" }));
    expect(key({ scope: "A" })).not.toBe(key({ scope: "B" }));
  });
});
