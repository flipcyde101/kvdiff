import { describe, expect, it } from "vitest";
import { findSectionBreak } from "../src/diff/sections.js";

/**
 * Eighth review, Neon R20: a one-part text list and the equal string are one message to Anthropic,
 * so when the message also changed elsewhere the break points at that change, not at the content
 * whose spelling alone differs.
 */
describe("R20: the break points at the real change in a message", () => {
  it("content spelled differently but equal, role changed: the role", () => {
    const prev = { model: "c", messages: [{ content: [{ text: "hello", type: "text" }], role: "user" }] };
    const curr = { model: "c", messages: [{ content: "hello", role: "assistant" }] };
    const br = findSectionBreak("anthropic", Buffer.from(JSON.stringify(prev)), Buffer.from(JSON.stringify(curr)));
    expect(br?.section).toBe("history");
    expect(br?.jsonPath).toBe("$.messages[0].role");
  });

  it("content changed for real: the content", () => {
    const prev = { model: "c", messages: [{ content: [{ text: "hello", type: "text" }], role: "user" }] };
    const curr = { model: "c", messages: [{ content: "goodbye", role: "user" }] };
    const br = findSectionBreak("anthropic", Buffer.from(JSON.stringify(prev)), Buffer.from(JSON.stringify(curr)));
    expect(br?.jsonPath).toMatch(/^\$\.messages\[0\]\.content/);
  });
});
