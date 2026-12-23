import { describe, expect, it } from "vitest";
import { permutations, useCopies } from "./helpers/audit-logs.js";

/**
 * Neon U12 (after Astra B10-04): Codex writes every counter of last_token_usage, so an explicit
 * `cache_write_input_tokens: 0` on a copy without cached_input_tokens is a count, not a placeholder.
 * It was dropped (only positive values were kept as evidence), so it was never checked against a
 * measured copy reporting writes.
 */

const { codexOf } = useCopies();
const outcome = (s: { requests: number; unmeasuredRequests: number }) => ({ requests: s.requests, unmeasuredRequests: s.unmeasuredRequests });

describe("U12: an explicit zero write on a sparse Codex copy is evidence", () => {
  it("measured 5,000 writes beside a sparse copy reporting 0 writes: contradictory, in both orders", () => {
    const m = { input_tokens: 100_000, cached_input_tokens: 90_000, cache_write_input_tokens: 5_000, output_tokens: 10 };
    const s = { input_tokens: 100_000, cache_write_input_tokens: 0, output_tokens: 1_000 };
    for (const order of permutations([m, s])) expect(outcome(codexOf(order))).toEqual({ requests: 0, unmeasuredRequests: 1 });
  });

  it("two sparse copies reporting 0 and 5,000 writes beside an implied-write measured copy: contradictory, every order", () => {
    const m = { input_tokens: 100_000, cached_input_tokens: 90_000, output_tokens: 10 };
    const s1 = { input_tokens: 100_000, cache_write_input_tokens: 0, output_tokens: 20 };
    const s2 = { input_tokens: 100_000, cache_write_input_tokens: 5_000, output_tokens: 30 };
    for (const order of permutations([m, s1, s2])) expect(outcome(codexOf(order))).toEqual({ requests: 0, unmeasuredRequests: 1 });
  });

  it("control: a sparse copy agreeing on 0 writes, or reporting no write field, stays measured", () => {
    const m = { input_tokens: 100_000, cached_input_tokens: 90_000, cache_write_input_tokens: 0, output_tokens: 10 };
    for (const s of [{ input_tokens: 100_000, cache_write_input_tokens: 0, output_tokens: 1_000 }, { input_tokens: 100_000, output_tokens: 1_000 }]) {
      for (const order of permutations([m, s])) expect(outcome(codexOf(order))).toEqual({ requests: 1, unmeasuredRequests: 0 });
    }
  });
});
