import { detectCompaction } from "../../src/diff/compaction.js";
import type { ProviderKind } from "../../src/types.js";

/**
 * Sizes for compaction fixtures (Astra R04). kvdiff confirms a compaction only when the request's own
 * sizes can explain the prompt the provider measured: the kept part's token bound (its bytes plus tool
 * framing) and the new items' bytes are both upper bounds, so a fixture that reports 78,000 cached
 * tokens needs a kept part that large in bytes, and a summary as large as its uncached tokens.
 */

const PROSE =
  "Keep the change small, run the tests after every edit, and read the file again before the next change to it. ";

/** Plain ASCII prose of exactly `bytes` bytes (no quotes or escapes, so its JSON size is its length). */
export function prose(bytes: number): string {
  const n = Math.max(0, Math.floor(bytes));
  return PROSE.repeat(Math.ceil(n / PROSE.length) + 1).slice(0, n);
}

/**
 * Text to add to the kept part so its token bound is `target`. `make(pad)` builds the earlier and the
 * compacted request with `pad` in a kept field (the system prompt); both bounds are linear in it.
 */
export function keptPad(
  provider: ProviderKind,
  make: (pad: string) => readonly [prev: Record<string, unknown>, curr: Record<string, unknown>],
  target: number
): string {
  const [p, c] = make("");
  const shape = detectCompaction(provider, p, c);
  if (!shape || shape.keptTokenBound === null) throw new Error("keptPad: the fixture has no known kept bound");
  if (shape.keptTokenBound > target) throw new Error(`keptPad: the kept part is already ${shape.keptTokenBound} > ${target}`);
  return prose(target - shape.keptTokenBound);
}

/** The demo's tools (src/demo/fixture.ts) in small: one definition. */
export const DEMO_TOOLS = [{ name: "bash_exec", description: "Execute a shell command in the workspace.", input_schema: { type: "object" } }];

const DEMO_SYSTEM_OPENING = "You are an expert TypeScript systems engineer working on the checkout-service monorepo.";

/**
 * The demo's system prompt, as large as the demo's usage says the tools and system prompt are: with
 * DEMO_TOOLS the kept part's bound is 77,800, just under the 78,000 tokens read after its compaction.
 */
export const DEMO_SYSTEM = `${DEMO_SYSTEM_OPENING} ${keptPad(
  "anthropic",
  (pad) => {
    const system = `${DEMO_SYSTEM_OPENING} ${pad}`;
    const history = Array.from({ length: 16 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `step ${i}` }));
    const summary = { role: "user", content: "This session is being continued from a previous conversation that ran out of context." };
    return [{ model: "m", system, tools: DEMO_TOOLS, messages: history }, { model: "m", system, tools: DEMO_TOOLS, messages: [summary] }];
  },
  77_800
)}`;

/** Summary text that holds the demo compaction's 4,800 uncached tokens (with room for the next prompt). */
export const DEMO_SUMMARY_DETAIL = prose(5_200);
