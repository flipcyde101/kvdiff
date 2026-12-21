import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/**
 * Neon U02 and Astra 11A01 (residuals of T09): on Anthropic the tools render in front of the system
 * prompt, so a clock is pinned only when the tools forwarded now are the baseline's tools as that
 * request was sent. The comparison is of bytes, per-tool breakpoints aside: never re-sorted (the
 * baseline was forwarded in its own order, and a breakpoint segment keeps its place), and never
 * through JSON.parse, which makes 9007199254740992 and 9007199254740993, or 1.0 and 1, the same.
 * When the two cannot be shown the same, the clock is forwarded as sent.
 */

const PINNED = "pinned volatile system timestamp to baseline";
const CC = '"cache_control":{"type":"ephemeral"}';
const tool = (name: string, schema = '{"type":"object"}', extra = "") => `{"name":"${name}","description":"v1","input_schema":${schema}${extra}}`;
const body = (clock: string, tools: string[] | null) =>
  `{"model":"claude-sonnet-4-5"${tools === null ? "" : `,"tools":[${tools.join(",")}]`},"system":[{"type":"text","text":"Current time: ${clock}"}],"messages":[{"role":"user","content":"hi"}]}`;

function heal(baseline: string, current: string, sortTools = false) {
  const res = healRequestPayload("anthropic", Buffer.from(current, "utf8"), { sortTools, healTimestamps: true, baselineBody: baseline });
  JSON.parse(baseline);
  return { pinned: res.changes.includes(PINNED), out: res.body.toString("utf8"), changes: res.changes };
}

describe("U02 1: an unsorted baseline is compared as it was sent", () => {
  it("baseline forwarded [b, a], current sorted to [a, b]: the prefix broke at tools[0], no pin", () => {
    const r = heal(body("09:00", [tool("b_write"), tool("a_read")]), body("10:00", [tool("b_write"), tool("a_read")]), true);
    expect(r.changes).toContain("reordered 2 tool definitions by name");
    expect(r.pinned).toBe(false);
    expect(r.out).toContain("Current time: 10:00");
  });

  it("control: a baseline forwarded sorted pins a current request sorted the same way", () => {
    const r = heal(body("09:00", [tool("a_read"), tool("b_write")]), body("10:00", [tool("b_write"), tool("a_read")]), true);
    expect(r.pinned).toBe(true);
    expect(r.out).toContain("Current time: 09:00");
  });

  it("control: unsorted on both sides without --heal pins", () => {
    expect(heal(body("09:00", [tool("b_write"), tool("a_read")]), body("10:00", [tool("b_write"), tool("a_read")])).pinned).toBe(true);
  });
});

describe("U02 2: a breakpoint segment keeps its place", () => {
  it("baseline [a, b+cc], current [b+cc, a]: forwarded [b+cc, a] differs, no pin", () => {
    const r = heal(body("09:00", [tool("a"), tool("b", undefined, `,${CC}`)]), body("10:00", [tool("b", undefined, `,${CC}`), tool("a")]), true);
    expect(r.pinned).toBe(false);
    expect(r.out).toContain("Current time: 10:00");
  });

  it("control: a breakpoint moved onto the same tools still pins", () => {
    expect(heal(body("09:00", [tool("a"), tool("b")]), body("10:00", [tool("a"), tool("b", undefined, `,${CC}`)])).pinned).toBe(true);
    expect(heal(body("09:00", [tool("a", undefined, `,${CC}`), tool("b")]), body("10:00", [tool("a"), tool("b")])).pinned).toBe(true);
  });
});

describe("U02 3, 11A01: values JSON.parse cannot tell apart", () => {
  const schema = (v: string) => `{"type":"object","properties":{"n":{"type":"integer","minimum":${v}}}}`;
  it.each([
    ["9007199254740992", "9007199254740993"],
    ["1.0", "1"],
    ["1e2", "100"],
  ])("%s then %s: no pin", (a, b) => {
    const r = heal(body("09:00", [tool("t", schema(a))]), body("10:00", [tool("t", schema(b))]));
    expect(r.pinned).toBe(false);
    expect(r.out).toContain("Current time: 10:00");
  });

  it("a duplicate key inside a schema that parses to the same value: no pin", () => {
    const a = '{"type":"string","type":"object"}';
    const b = '{"type":"object"}';
    expect(heal(body("09:00", [tool("t", a)]), body("10:00", [tool("t", b)])).pinned).toBe(false);
  });

  it("control: the same large integer, byte for byte, pins", () => {
    const s = schema("9007199254740993");
    expect(heal(body("09:00", [tool("t", s)]), body("10:00", [tool("t", s)])).pinned).toBe(true);
  });

  it("control: changed description or an added tool still does not pin; no tools on either side pins", () => {
    expect(heal(body("09:00", [tool("t")]), body("10:00", [tool("t").replace("v1", "v2")])).pinned).toBe(false);
    expect(heal(body("09:00", [tool("t")]), body("10:00", [tool("t"), tool("u")])).pinned).toBe(false);
    expect(heal(body("09:00", [tool("t")]), body("10:00", null)).pinned).toBe(false);
    expect(heal(body("09:00", null), body("10:00", null)).pinned).toBe(true);
  });
});
