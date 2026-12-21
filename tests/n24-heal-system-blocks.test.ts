import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/*
 * N24: system text is pinned block by block in the order the provider reads it, and only while
 * everything before is already the same as in the baseline. Once a block differs in anything but
 * its clock (or has no counterpart, or another role), the cache prefix ends there: pinning a later
 * block would only hand the model a stale clock. OpenAI Chat system messages whose content is a
 * list of text parts are read like any other block.
 */

const PINNED = ["pinned volatile system timestamp to baseline"];

function heal(provider: "anthropic" | "openai" | "gemini", baseline: unknown, current: unknown) {
  const sent = JSON.stringify(current);
  const res = healRequestPayload(provider, Buffer.from(sent, "utf8"), { sortTools: false, healTimestamps: true, baselineBody: JSON.stringify(baseline) });
  return { res, sent, out: res.body.toString("utf8") };
}

const text = (t: string) => ({ type: "text", text: t });
const user = { role: "user", content: "hi" };

const anthropic = (...blocks: string[]) => ({ model: "claude-sonnet-4-5", system: blocks.map(text), messages: [user] });
const gemini = (...parts: string[]) => ({ systemInstruction: { parts: parts.map((t) => ({ text: t })) }, contents: [{ role: "user", parts: [{ text: "hi" }] }] });
const chat = (...system: Array<string | { role: string; content: unknown }>) => ({
  model: "gpt-5",
  messages: [...system.map((s) => (typeof s === "string" ? { role: "system", content: s } : s)), user],
});

describe("N24: a block is pinned only while everything before it matches the baseline", () => {
  it("leaves the clock alone after an earlier block changed (the reviewer's example)", () => {
    for (const [provider, make] of [
      ["anthropic", anthropic],
      ["gemini", gemini],
      ["openai", chat],
    ] as const) {
      const { res, sent, out } = heal(provider, make("Mode: READ-ONLY.", "Current time: 09:00"), make("Mode: WRITE.", "Current time: 10:00"));
      expect(out, provider).toBe(sent);
      expect(res.changes, provider).toEqual([]);
    }
  });

  it("still pins a later block when the earlier ones are identical or differ only in their own clock", () => {
    for (const [provider, make] of [
      ["anthropic", anthropic],
      ["gemini", gemini],
      ["openai", chat],
    ] as const) {
      const same = heal(provider, make("Mode: READ-ONLY.", "Current time: 09:00"), make("Mode: READ-ONLY.", "Current time: 10:00"));
      expect(same.out, provider).toBe(JSON.stringify(make("Mode: READ-ONLY.", "Current time: 09:00")));
      expect(same.res.changes, provider).toEqual(PINNED);

      const two = heal(provider, make("Today's date: 2026-12-17", "Current time: 23:59"), make("Today's date: 2026-12-18", "Current time: 00:04"));
      expect(two.out, provider).toBe(JSON.stringify(make("Today's date: 2026-12-17", "Current time: 23:59")));
      expect(two.res.changes, provider).toEqual(PINNED);
    }
  });

  it("stops at a block whose text changed, keeping the pins before it", () => {
    const { out, res } = heal(
      "anthropic",
      anthropic("Current time: 09:00", "Mode: READ-ONLY.", "Today's date: 2026-12-17"),
      anthropic("Current time: 10:00", "Mode: WRITE.", "Today's date: 2026-12-18")
    );
    expect(out).toBe(JSON.stringify(anthropic("Current time: 09:00", "Mode: WRITE.", "Today's date: 2026-12-18")));
    expect(res.changes).toEqual(PINNED);
  });

  it("stops where the baseline has no block, or has a block of another form", () => {
    const extra = heal("anthropic", anthropic("Rules."), anthropic("Rules.", "Current time: 10:00"));
    expect(extra.out).toBe(extra.sent);
    const form = heal("anthropic", { model: "m", system: "Current time: 09:00", messages: [user] }, anthropic("Current time: 10:00"));
    expect(form.out).toBe(form.sent);
    // A block that is not text ends the walk: nothing after it can be compared.
    const base = { systemInstruction: { parts: [{ inlineData: { mimeType: "image/png", data: "QQ==" } }, { text: "Current time: 09:00" }] }, contents: [] };
    const curr = { systemInstruction: { parts: [{ inlineData: { mimeType: "image/png", data: "Qg==" } }, { text: "Current time: 10:00" }] }, contents: [] };
    const opaque = heal("gemini", base, curr);
    expect(opaque.out).toBe(opaque.sent);
  });
});

describe("N24: an OpenAI Chat system message is its role as well as its place", () => {
  it("leaves the clock alone when the message's role changed (the reviewer's example)", () => {
    const { res, sent, out } = heal(
      "openai",
      chat({ role: "developer", content: "Current time: 09:00" }),
      chat({ role: "system", content: "Current time: 10:00" })
    );
    expect(out).toBe(sent);
    expect(res.changes).toEqual([]);
  });

  it("leaves a later message alone after an earlier one changed role", () => {
    const { sent, out } = heal(
      "openai",
      chat({ role: "developer", content: "Rules." }, "Current time: 09:00"),
      chat({ role: "system", content: "Rules." }, "Current time: 10:00")
    );
    expect(out).toBe(sent);
  });

  it("still pins when the role is the same", () => {
    for (const role of ["system", "developer"]) {
      const { res, out } = heal("openai", chat({ role, content: "Current time: 09:00" }), chat({ role, content: "Current time: 10:00" }));
      expect(out).toBe(JSON.stringify(chat({ role, content: "Current time: 09:00" })));
      expect(res.changes).toEqual(PINNED);
    }
  });
});

describe("N24: OpenAI Chat system content given as a list of text parts", () => {
  it("pins the clock in a text part (the reviewer's example)", () => {
    const { res, out } = heal(
      "openai",
      chat({ role: "system", content: [text("Current time: 09:00")] }),
      chat({ role: "system", content: [text("Current time: 10:00")] })
    );
    expect(out).toBe(JSON.stringify(chat({ role: "system", content: [text("Current time: 09:00")] })));
    expect(res.changes).toEqual(PINNED);
  });

  it("walks the parts in order and stops at the first that differs", () => {
    const same = heal(
      "openai",
      chat({ role: "system", content: [text("Rules."), text("Current time: 09:00")] }, "Today's date: 2026-12-17"),
      chat({ role: "system", content: [text("Rules."), text("Current time: 10:00")] }, "Today's date: 2026-12-18")
    );
    expect(same.out).toBe(JSON.stringify(chat({ role: "system", content: [text("Rules."), text("Current time: 09:00")] }, "Today's date: 2026-12-17")));

    const changed = heal(
      "openai",
      chat({ role: "system", content: [text("Mode: READ-ONLY."), text("Current time: 09:00")] }),
      chat({ role: "system", content: [text("Mode: WRITE."), text("Current time: 10:00")] })
    );
    expect(changed.out).toBe(changed.sent);
    expect(changed.res.changes).toEqual([]);
  });

  it("a string and a list of parts are different forms", () => {
    const { sent, out } = heal("openai", chat("Current time: 09:00"), chat({ role: "system", content: [text("Current time: 10:00")] }));
    expect(out).toBe(sent);
  });
});
