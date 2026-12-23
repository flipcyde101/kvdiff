import { describe, expect, it } from "vitest";
import { useHealProxy } from "./helpers/heal-proxy.js";

/**
 * Neon T09 (proxy side): a Gemini request names its model in the URL, so a model switch is checked
 * against the baseline turn's recorded model: no pin across it.
 */

const setup = useHealProxy();

describe("T09: no Gemini pin across a model switch", () => {
  const OK = (model: string) =>
    JSON.stringify({
      candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1, totalTokenCount: 11, cachedContentTokenCount: 0 },
      modelVersion: model,
    });
  const body = (clock: string, turns: number) =>
    JSON.stringify({
      systemInstruction: { parts: [{ text: `Current time: ${clock}` }] },
      contents: Array.from({ length: turns }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: i === 0 ? "Fix login." : `step ${i}` }] })),
    });

  async function run(firstModel: string, secondModel: string) {
    const { proxy, seen } = await setup({ healTimestamps: true }, OK(firstModel));
    const post = async (model: string, b: string) => {
      const r = await fetch(`${proxy.url}/v1beta/models/${model}:generateContent`, { method: "POST", headers: { "content-type": "application/json" }, body: b });
      await r.text();
    };
    await post(firstModel, body("09:00", 1));
    await post(secondModel, body("10:00", 3));
    return JSON.parse(seen[1].toString("utf8")) as { systemInstruction: { parts: Array<{ text: string }> } };
  }

  it("another model: the clock is forwarded as sent", async () => {
    expect((await run("gemini-2.5-flash", "gemini-2.5-pro")).systemInstruction.parts[0].text).toBe("Current time: 10:00");
  });

  it("control: the same model is pinned", async () => {
    expect((await run("gemini-2.5-pro", "gemini-2.5-pro")).systemInstruction.parts[0].text).toBe("Current time: 09:00");
  });
});
