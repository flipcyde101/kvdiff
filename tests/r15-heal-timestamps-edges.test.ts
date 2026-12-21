import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/*
 * Neon R15 and Astra 8A01: --heal-timestamps pins a clock only while everything before it is the
 * same as in the baseline. Three ways the walk missed a difference before the clock:
 * - an empty `content: []` (or absent content) on a Chat system message produced no block, so a
 *   role change there went unseen (R15.1);
 * - a block's other members were not compared: a Chat message's `name` (8A01), a Gemini
 *   instruction's `role` or a part's `thought`, an Anthropic block's `citations`, and the type of
 *   a text part (R15.2);
 * - a clock line under an unfinished sentence was refused, but the clock line right below it
 *   was still pinned (R15.3).
 */

const PINNED = ["pinned volatile system timestamp to baseline"];
const user = { role: "user", content: "hi" };

function heal(provider: "anthropic" | "openai" | "gemini", baseline: unknown, current: unknown) {
  const sent = JSON.stringify(current);
  const res = healRequestPayload(provider, Buffer.from(sent, "utf8"), { sortTools: false, healTimestamps: true, baselineBody: JSON.stringify(baseline) });
  return { res, sent, out: res.body.toString("utf8") };
}

const unchanged = (r: ReturnType<typeof heal>) => {
  expect(r.out).toBe(r.sent);
  expect(r.res.changes).toEqual([]);
};
const pinned = (r: ReturnType<typeof heal>, from: string, to: string) => {
  expect(r.out).toBe(r.sent.replace(from, to));
  expect(r.res.changes).toEqual(PINNED);
};

describe("R15.1: an empty or absent Chat system content still counts", () => {
  const chat = (role0: string, content0: unknown, clock: string) => ({
    model: "gpt-5",
    messages: [{ role: role0, ...(content0 === undefined ? {} : { content: content0 }) }, { role: "system", content: `Current time: ${clock}` }, user],
  });

  it("a role flip on an empty message stops the walk", () => {
    unchanged(heal("openai", chat("developer", [], "09:00"), chat("system", [], "10:00")));
  });

  it("control: the same empty message lets the later clock be pinned", () => {
    pinned(heal("openai", chat("developer", [], "09:00"), chat("developer", [], "10:00")), "10:00", "09:00");
  });
});

describe("R15.2 / 8A01: a block's other members are compared", () => {
  const chatNamed = (name: string, clock: string) => ({
    model: "gpt-5",
    messages: [
      { role: "system", name, content: "Mode: review." },
      { role: "developer", content: [{ type: "text", text: `Current time: ${clock}` }] },
      user,
    ],
  });

  it("8A01: a changed Chat message name stops the walk", () => {
    unchanged(heal("openai", chatNamed("planner", "17:00"), chatNamed("reviewer", "18:00")));
  });

  it("8A01 control: an unchanged name lets the clock be pinned", () => {
    pinned(heal("openai", chatNamed("planner", "17:00"), chatNamed("planner", "18:00")), "18:00", "17:00");
  });

  const gemini = (role: string | undefined, thought: boolean | undefined, clock: string) => ({
    systemInstruction: {
      ...(role ? { role } : {}),
      parts: [{ text: "Mode: review.", ...(thought === undefined ? {} : { thought }) }, { text: `Current time: ${clock}` }],
    },
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
  });

  it("a changed Gemini instruction role or part thought stops the walk", () => {
    unchanged(heal("gemini", gemini("user", undefined, "09:00"), gemini("system", undefined, "10:00")));
    unchanged(heal("gemini", gemini(undefined, false, "09:00"), gemini(undefined, true, "10:00")));
  });

  it("control: unchanged Gemini metadata lets the clock be pinned", () => {
    pinned(heal("gemini", gemini("user", true, "09:00"), gemini("user", true, "10:00")), "10:00", "09:00");
  });

  const anthropic = (citations: unknown, clock: string) => ({
    model: "claude-sonnet-4-5",
    system: [{ type: "text", text: "Mode: review.", ...(citations === undefined ? {} : { citations }) }, { type: "text", text: `Current time: ${clock}` }],
    messages: [user],
  });

  it("changed Anthropic citations stop the walk", () => {
    const cite = (t: string) => [{ type: "char_location", cited_text: t, document_index: 0, start_char_index: 0, end_char_index: 1 }];
    unchanged(heal("anthropic", anthropic(cite("a"), "09:00"), anthropic(cite("b"), "10:00")));
  });

  it("control: a cache_control change alone does not stop the walk", () => {
    const withCc = (cc: boolean, clock: string) => ({
      model: "claude-sonnet-4-5",
      system: [{ type: "text", text: "Mode: review.", ...(cc ? { cache_control: { type: "ephemeral" } } : {}) }, { type: "text", text: `Current time: ${clock}` }],
      messages: [user],
    });
    pinned(heal("anthropic", withCc(false, "09:00"), withCc(true, "10:00")), "10:00", "09:00");
  });
});

describe("R15.3: a refused clock line refuses the clock line below it", () => {
  const sys = (date: string, clock: string) => ({
    model: "claude-sonnet-4-5",
    system: `Escalate only when the header reads\nToday's date: ${date}\nCurrent time: ${clock}`,
    messages: [user],
  });

  it("neither clock line under the unfinished sentence is pinned", () => {
    unchanged(heal("anthropic", sys("2026-12-17", "17:00"), sys("2026-12-17", "18:00")));
  });

  it("control: under a finished sentence both lines are pinned", () => {
    const ok = (clock: string) => ({ model: "claude-sonnet-4-5", system: `Follow the rules.\nToday's date: 2026-12-17\nCurrent time: ${clock}`, messages: [user] });
    pinned(heal("anthropic", ok("17:00"), ok("18:00")), "18:00", "17:00");
  });
});
