import { describe, expect, it } from "vitest";
import { parseProviderBody } from "../src/proxy/server.js";

/*
 * Astra round 9 7A01: on an unknown route a body that names no operation was read as the first of
 * the provider's operations whose container member it carried, whatever that member held. A
 * gateway's scalar `output` text beside finished Chat choices therefore made the reply read as an
 * unfinished Responses object. A member that holds only a string, number or boolean is not a
 * generation container: an operation whose container is present in that form is now read after
 * the operations whose containers are there.
 */
type Provider = Parameters<typeof parseProviderBody>[0];
const status = (provider: Provider, body: unknown) => {
  const out = parseProviderBody(provider, JSON.stringify(body), undefined);
  return out.kind === "readable" ? out.generationStatus : "malformed";
};
const usage = { prompt_tokens: 10 };
const fin = { index: 0, finish_reason: "stop" };

describe("7A01 (round 9): scalar metadata does not hide an unnamed reply's choices", () => {
  it.each(["openai", "local-openai"] as const)("%s: the reviewer's example is complete", (provider) => {
    expect(status(provider, { output: "gateway display text", choices: [fin], usage })).toBe("complete");
    expect(status(provider, { output: 3, choices: [fin], usage })).toBe("complete");
    expect(status(provider, { output: true, choices: [fin], usage })).toBe("complete");
  });

  it("the choices are still read strictly", () => {
    expect(status("openai", { output: "gateway display text", choices: [{ index: 0 }], usage })).toBe("unterminated");
    expect(status("openai", { output: "gateway display text", choices: [], usage })).toBe("unterminated");
  });

  it("control: a scalar output with no choices is still not a finished reply", () => {
    expect(status("openai", { output: "gateway display text", usage })).toBe("unterminated");
  });

  it("control (round 7): an output member that may be a broken Responses container still decides first", () => {
    expect(status("openai", { output: null, choices: [fin], usage })).toBe("unterminated");
    expect(status("openai", { output: {}, choices: [fin], usage })).toBe("unterminated");
  });

  it("control: a real Responses output list still comes first", () => {
    expect(status("openai", { output: [], status: "completed", choices: [{ index: 0 }], usage: { input_tokens: 1 } })).toBe("complete");
    expect(status("openai", { output: [], choices: [fin], usage })).toBe("unterminated");
  });
});
