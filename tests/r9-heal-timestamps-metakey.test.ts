import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/*
 * Neon round 3 S05 (a regression of R15 / R16): `--heal-timestamps` compared a system block's
 * other members by parsing them and sorting their keys recursively.
 * - A valid Gemini system part whose opaque `videoMetadata` nests deeply overflowed the stack. The
 *   error escaped to the outer guard, so the request lost its tool sorting too.
 * - Parsing collapsed what the provider may read differently: a key named twice, integers above
 *   2^53, and a `cache_control` member on a provider where it is not a cache marker.
 * The comparison is now depth-bounded and works on the bytes: a block whose members cannot be
 * compared ends the walk (no clock is pinned from there on), and nothing else is lost.
 */

const PINNED = "pinned volatile system timestamp to baseline";

function heal(provider: "openai" | "gemini" | "anthropic", baseline: string, current: string, sortTools = false) {
  const res = healRequestPayload(provider, Buffer.from(current, "utf8"), { sortTools, healTimestamps: true, baselineBody: baseline });
  return { res, out: res.body.toString("utf8") };
}

const gemini = (videoMetadata: string, clock: string, tools = "") =>
  `{"systemInstruction":{"parts":[{"text":"Mode: review.","videoMetadata":${videoMetadata}},{"text":"Current time: ${clock}"}]},` +
  `"contents":[{"role":"user","parts":[{"text":"hi"}]}]${tools}}`;
const UNSORTED_TOOLS = ',"tools":[{"functionDeclarations":[{"name":"z"},{"name":"a"}]}]';

describe("S05.1: deep system part metadata never aborts healing", () => {
  const deep = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;
  const deepMeta = `{"fps":${deep}}`;

  it.each([
    ["the current request", '{"fps":1}', deepMeta],
    ["the baseline and the current request", deepMeta, deepMeta],
  ])("deep metadata in %s: tools are still sorted and nothing throws; the deep part ends the walk", (_where, baseMeta, currMeta) => {
    const current = gemini(currMeta, "10:00", UNSORTED_TOOLS);
    const { res, out } = heal("gemini", gemini(baseMeta, "09:00", UNSORTED_TOOLS), current, true);
    expect(res.skipped).toBeUndefined();
    expect(res.changes).toEqual(["reordered 2 Gemini function declarations by name"]);
    expect(out).toContain("Current time: 10:00");
    expect(out).toContain('[{"name":"a"},{"name":"z"}]');
  });

  it("control: shallow metadata, same on both sides, lets the clock be pinned", () => {
    const meta = '{"fps":[[[1]]]}';
    const current = gemini(meta, "10:00", UNSORTED_TOOLS);
    const { res, out } = heal("gemini", gemini(meta, "09:00", UNSORTED_TOOLS), current, true);
    expect(res.changes).toEqual(["reordered 2 Gemini function declarations by name", PINNED]);
    expect(out).toContain("Current time: 09:00");
  });

  it("control: the same metadata in another key order still matches", () => {
    const current = gemini('{"startOffset":"1s","fps":2}', "10:00");
    const { res, out } = heal("gemini", gemini('{"fps":2,"startOffset":"1s"}', "09:00"), current);
    expect(res.changes).toEqual([PINNED]);
    expect(out).toBe(current.replace("10:00", "09:00"));
  });
});

describe("S05.2 / S05.3: what parsing collapsed is now a difference", () => {
  it("a Chat baseline that names a system message twice gives no pin", () => {
    const req = (name: string, clock: string) =>
      `{"model":"m","messages":[{"role":"system",${name},"content":"Mode: review."},{"role":"system","content":"Current time: ${clock}"},{"role":"user","content":"hi"}]}`;
    const current = req('"name":"bob"', "10:00");
    const { res, out } = heal("openai", req('"name":"alice","name":"bob"', "09:00"), current);
    expect(out).toBe(current);
    expect(res.changes).toEqual([]);
  });

  it("current Gemini metadata with a key named twice gives no pin", () => {
    const current = gemini('{"fps":1,"fps":2}', "10:00");
    const { res, out } = heal("gemini", gemini('{"fps":2}', "09:00"), current);
    expect(out).toBe(current);
    expect(res.changes).toEqual([]);
  });

  it("Gemini metadata in both spellings of one field gives no pin", () => {
    const meta = '{"startOffset":"1s","start_offset":"2s"}';
    const current = gemini(meta, "10:00");
    const { res, out } = heal("gemini", gemini(meta, "09:00"), current);
    expect(out).toBe(current);
    expect(res.changes).toEqual([]);
  });

  it("integers above 2^53 that differ are a difference", () => {
    const current = gemini('{"n":9007199254740993}', "10:00");
    const { res, out } = heal("gemini", gemini('{"n":9007199254740992}', "09:00"), current);
    expect(out).toBe(current);
    expect(res.changes).toEqual([]);
  });

  it("control: the same large integer, spelled the same, still matches", () => {
    const current = gemini('{"n":9007199254740993}', "10:00");
    const { res } = heal("gemini", gemini('{"n":9007199254740993}', "09:00"), current);
    expect(res.changes).toEqual([PINNED]);
  });

  it("a cache_control member is ignored only where it marks a cache (Anthropic)", () => {
    const chat = (cc: string, clock: string) =>
      `{"model":"m","messages":[{"role":"system","content":"Mode: review."${cc}},{"role":"system","content":"Current time: ${clock}"},{"role":"user","content":"hi"}]}`;
    const current = chat("", "10:00");
    const { res, out } = heal("openai", chat(',"cache_control":{"type":"ephemeral"}', "09:00"), current);
    expect(out).toBe(current);
    expect(res.changes).toEqual([]);

    const anthropic = (cc: string, clock: string) =>
      `{"model":"c","system":[{"type":"text","text":"Mode: review."${cc}},{"type":"text","text":"Current time: ${clock}"}],"messages":[{"role":"user","content":"hi"}]}`;
    const a = heal("anthropic", anthropic(',"cache_control":{"type":"ephemeral"}', "09:00"), anthropic("", "10:00"));
    expect(a.res.changes).toEqual([PINNED]);
  });
});
