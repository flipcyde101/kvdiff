import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/*
 * Neon round 3 S09, three residuals of the round 8 heal changes:
 * 1. The closed Anthropic table refused a top-level `cache_control` (automatic prompt caching),
 *    so every such request skipped healing.
 * 2. A clock line under a clock line was pinned only when the line above also looked like a field
 *    line, which a valid clock label (`Current date/time:`, `Today's date:2026-12-17`) does not.
 * 3. A Chat system message with absent, null and empty-list content gave the same marker, so a
 *    changed leading message did not end the walk.
 */

const PINNED = "pinned volatile system timestamp to baseline";

describe("S09.1: Anthropic top-level cache_control", () => {
  const req = (cc: string) =>
    `{"model":"c","max_tokens":5,${cc}"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"z","input_schema":{}},{"name":"a","input_schema":{}}]}`;

  it.each([
    ["an ephemeral marker", '"cache_control":{"type":"ephemeral"},'],
    ["an ephemeral marker with a ttl", '"cache_control":{"type":"ephemeral","ttl":"1h"},'],
  ])("%s is understood and the tools are sorted", (_label, cc) => {
    const res = healRequestPayload("anthropic", Buffer.from(req(cc), "utf8"), { operation: "anthropic.messages" });
    expect(res.skipped).toBeUndefined();
    expect(res.changes).toEqual(["reordered 2 tool definitions by name"]);
  });

  it.each([
    ["a marker of another type", '"cache_control":{"type":"persistent"},', /^cache_control\.type has an unsupported value$/],
    ["a marker with an unknown member", '"cache_control":{"type":"ephemeral","x_note":1},', /^cache_control has an unsupported member$/],
    ["a marker that is not an object", '"cache_control":"ephemeral",', /^cache_control is not an object$/],
  ])("%s is forwarded as sent", (_label, cc, reason) => {
    const body = Buffer.from(req(cc), "utf8");
    const res = healRequestPayload("anthropic", body, { operation: "anthropic.messages" });
    expect(res.body.equals(body)).toBe(true);
    expect(res.skipped).toMatch(reason);
  });
});

describe("S09.2: consecutive clock lines under any clock label", () => {
  const heal = (system: (clock: string) => string) => {
    const current = `{"model":"c","system":${JSON.stringify(system("11:00"))},"messages":[{"role":"user","content":"hi"}]}`;
    const baseline = `{"model":"c","system":${JSON.stringify(system("10:00"))},"messages":[{"role":"user","content":"hi"}]}`;
    const res = healRequestPayload("anthropic", Buffer.from(current, "utf8"), { sortTools: false, healTimestamps: true, baselineBody: baseline });
    return { res, out: res.body.toString("utf8"), current };
  };

  it.each([
    ["Current date/time", (c: string) => `Current date/time: 2026-12-17 ${c}\nCurrent UTC: ${c}`],
    ["Current date & time", (c: string) => `Current date & time: 2026-12-17 ${c}\nCurrent UTC: ${c}`],
    ["Today's date with no space", (c: string) => `Today's date:2026-12-17\nCurrent time: ${c}\nCurrent UTC: ${c}`],
  ])("%s followed by more clock lines: every line is pinned", (_label, system) => {
    const { res, out, current } = heal(system);
    expect(res.changes).toEqual([PINNED]);
    expect(out).toBe(current.replaceAll("11:00", "10:00"));
  });

  it("control (R15.3): clock lines under an unfinished sentence are still not pinned", () => {
    const { res, out, current } = heal((c) => `Escalate only when the header reads\nCurrent date/time: 2026-12-17 ${c}\nCurrent UTC: ${c}`);
    expect(out).toBe(current);
    expect(res.changes).toEqual([]);
  });
});

describe("S09.3: absent, null and empty-list Chat system content are three different blocks", () => {
  const req = (first: string, clock: string) =>
    `{"model":"m","messages":[${first},{"role":"system","content":"Current time: ${clock}"},{"role":"user","content":"hi"}]}`;
  const heal = (baseFirst: string, currFirst: string) => {
    const current = req(currFirst, "10:00");
    const res = healRequestPayload("openai", Buffer.from(current, "utf8"), { sortTools: false, healTimestamps: true, baselineBody: req(baseFirst, "09:00") });
    return { res, out: res.body.toString("utf8"), current };
  };

  it.each([
    ["null", '{"role":"system","content":null}'],
    ["absent", '{"role":"system"}'],
  ])("a baseline whose leading content was %s does not match an empty list", (_label, baseFirst) => {
    const { res, out, current } = heal(baseFirst, '{"role":"system","content":[]}');
    expect(out).toBe(current);
    expect(res.changes).toEqual([]);
  });

  it("control: the same empty list on both sides lets the later clock be pinned", () => {
    const { res, out, current } = heal('{"role":"system","content":[]}', '{"role":"system","content":[]}');
    expect(res.changes).toEqual([PINNED]);
    expect(out).toBe(current.replace("10:00", "09:00"));
  });
});
