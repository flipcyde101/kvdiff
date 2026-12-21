import { describe, expect, it } from "vitest";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import { findSectionBreak } from "../src/diff/sections.js";

/*
 * Neon round 6 V18: a Responses continuation that uses a stored prompt and sends neither `input` nor
 * `instructions` ({ previous_response_id, prompt: { id } }) skipped the Responses branch: its
 * fingerprint dropped previousResponseId (no parent link, no missing-parent verdict, a measured $0
 * first turn), and the section diff compared `prompt` as a raw completion prompt.
 */

const fp = (body: object) => extractConversationFingerprint("openai", Buffer.from(JSON.stringify(body)));
const buf = (body: object) => Buffer.from(JSON.stringify(body));

describe("V18: a stored-prompt continuation is a continuation", () => {
  it("keeps its parent id", () => {
    expect(fp({ model: "gpt-5.4", previous_response_id: "resp_1", prompt: { id: "pmpt_abc" } }).previousResponseId).toBe("resp_1");
  });

  it("a changed stored prompt is a system change, not a history one", () => {
    const prev = { model: "gpt-5.4", previous_response_id: "resp_1", prompt: { id: "pmpt_abc" } };
    const curr = { model: "gpt-5.4", previous_response_id: "resp_2", prompt: { id: "pmpt_xyz" } };
    expect(findSectionBreak("openai", buf(prev), buf(curr))?.section).toBe("system");
  });

  it("control: a raw completion prompt and an input continuation are unchanged", () => {
    expect(fp({ model: "x", prompt: "Once upon" }).history).toEqual({ kind: "prompt", text: "Once upon" });
    expect(fp({ model: "gpt-5.4", previous_response_id: "resp_1", input: "go on" }).previousResponseId).toBe("resp_1");
    expect(findSectionBreak("local-openai", buf({ prompt: "abc" }), buf({ prompt: "abd" }))?.section).toBe("history");
  });
});
