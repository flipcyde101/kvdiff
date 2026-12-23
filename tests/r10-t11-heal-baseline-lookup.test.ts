import { describe, expect, it, vi } from "vitest";
import { useHealProxy } from "./helpers/heal-proxy.js";

/**
 * Neon T11: a failed --heal-timestamps baseline lookup (SQLITE_BUSY, an I/O error) costs the request
 * its clock pin only. Tool sorting and the prompt_cache_key still apply.
 */

const setup = useHealProxy();

const CHAT_OK = JSON.stringify({
  id: "c1", object: "chat.completion", model: "gpt-5", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11, prompt_tokens_details: { cached_tokens: 0 } },
});

describe("T11: a failed baseline lookup skips only the clock pin", () => {
  it("tools are sorted and the cache key injected", async () => {
    const { proxy, store, seen } = await setup({ heal: true, healCacheKey: true, healTimestamps: true }, CHAT_OK);
    vi.spyOn(store, "selectBaseline").mockImplementation(() => {
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    });
    const fn = (name: string) => ({ type: "function", function: { name, parameters: { type: "object" } } });
    const body = JSON.stringify({ model: "gpt-5", messages: [{ role: "system", content: "Current time: 10:00" }, { role: "user", content: "hi" }], tools: [fn("z"), fn("a")] });
    const res = await fetch(`${proxy.url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect(res.status).toBe(200);
    await res.text();
    const sent = JSON.parse(seen[0].toString("utf8")) as { tools: Array<{ function: { name: string } }>; prompt_cache_key?: string };
    expect(sent.tools.map((t) => t.function.name)).toEqual(["a", "z"]);
    expect(sent.prompt_cache_key).toBe("kvdiff-s");
  });
});
