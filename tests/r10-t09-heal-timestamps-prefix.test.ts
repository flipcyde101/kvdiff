import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/**
 * Neon T09: a clock is pinned only where it can save a cache prefix. A request on another model
 * shares no cache with its baseline, and on Anthropic the tools render in front of the system
 * prompt, so changed tools end the prefix before the clock. Either way the clock is forwarded as
 * sent. The tools are compared as the request is forwarded: per-tool breakpoints aside, and in
 * sorted order when --heal sorts them.
 */

const PINNED = "pinned volatile system timestamp to baseline";
const user = { role: "user", content: "hi" };
const tool = (name: string, description = "v1") => ({ name, description, input_schema: { type: "object" } });
const anthropic = (clock: string, extra: Record<string, unknown> = {}) => ({ model: "claude-sonnet-4-5", system: [{ type: "text", text: `Current time: ${clock}` }], messages: [user], ...extra });

function heal(provider: "anthropic" | "openai", baseline: unknown, current: unknown, sortTools = false) {
  const sent = JSON.stringify(current);
  const res = healRequestPayload(provider, Buffer.from(sent, "utf8"), { sortTools, healTimestamps: true, baselineBody: JSON.stringify(baseline) });
  return { res, sent, out: res.body.toString("utf8") };
}

describe("T09: no pin across a model switch", () => {
  it("Anthropic and OpenAI Chat", () => {
    const a = heal("anthropic", anthropic("09:00"), { ...anthropic("10:00"), model: "claude-opus-4-5" });
    expect(a.out).toBe(a.sent);
    const chat = (model: string, clock: string) => ({ model, messages: [{ role: "system", content: `Current time: ${clock}` }, user] });
    const o = heal("openai", chat("gpt-5-mini", "09:00"), chat("gpt-5", "10:00"));
    expect(o.out).toBe(o.sent);
  });

  it("control: the same model still pins", () => {
    expect(heal("anthropic", anthropic("09:00"), anthropic("10:00")).res.changes).toEqual([PINNED]);
  });
});

describe("T09: no pin behind changed Anthropic tools", () => {
  it("a changed description or an added tool", () => {
    for (const tools of [[tool("read_file", "v2")], [tool("read_file"), tool("write_file")]]) {
      const r = heal("anthropic", anthropic("09:00", { tools: [tool("read_file")] }), anthropic("10:00", { tools }));
      expect(r.out).toBe(r.sent);
    }
  });

  it("control: the same tools pin, a moved breakpoint aside, and in sorted order when --heal sorts them", () => {
    const base = anthropic("09:00", { tools: [tool("a_read"), tool("b_write")] });
    const moved = anthropic("10:00", { tools: [tool("a_read"), { ...tool("b_write"), cache_control: { type: "ephemeral" } }] });
    expect(heal("anthropic", base, moved).res.changes).toEqual([PINNED]);
    const unsorted = anthropic("10:00", { tools: [tool("b_write"), tool("a_read")] });
    expect(heal("anthropic", base, unsorted, true).res.changes).toContain(PINNED);
    expect(heal("anthropic", base, unsorted, false).res.changes).toEqual([]);
  });

  it("control: OpenAI renders the system message before the tools, so changed tools still pin", () => {
    const chat = (clock: string, tools: unknown[]) => ({ model: "gpt-5", tools, messages: [{ role: "system", content: `Current time: ${clock}` }, user] });
    const fn = (name: string, d: string) => ({ type: "function", function: { name, description: d, parameters: { type: "object" } } });
    expect(heal("openai", chat("09:00", [fn("f", "v1")]), chat("10:00", [fn("f", "v2")])).res.changes).toEqual([PINNED]);
  });
});
