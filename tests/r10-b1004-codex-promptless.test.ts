import { describe, expect, it } from "vitest";
import { permutations, useCopies } from "./helpers/audit-logs.js";

/**
 * Astra B10-04: a promptless Codex copy (input_tokens 0) that explicitly reports zero cache counters
 * describes the request differently from a measured copy with the same cumulative totals. Its
 * reported zeros are evidence, not placeholders, so the copies contradict each other and the request
 * is unmeasured in every order, instead of the measured copy taking the promptless copy's output.
 * A missing field is still no evidence.
 */

const { codexOf } = useCopies();
const outcome = (s: { requests: number; unmeasuredRequests: number }) => ({ requests: s.requests, unmeasuredRequests: s.unmeasuredRequests });

const measured = { input_tokens: 100_000, cached_input_tokens: 90_000, cache_write_input_tokens: 5_000, output_tokens: 10 };
const promptless = { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1_000 };

describe("B10-04: a promptless copy's reported zeros are evidence", () => {
  it("beside a measured copy, in both orders", () => {
    for (const order of permutations([measured, promptless])) expect(outcome(codexOf(order))).toEqual({ requests: 0, unmeasuredRequests: 1 });
  });

  it("beside two compatible measured copies, in every order", () => {
    for (const order of permutations([measured, promptless, { ...measured, output_tokens: 20 }])) {
      expect(outcome(codexOf(order))).toEqual({ requests: 0, unmeasuredRequests: 1 });
    }
  });

  it("control: alone it is an unmeasured request, as before", () => {
    expect(outcome(codexOf([promptless]))).toEqual({ requests: 0, unmeasuredRequests: 1 });
  });

  it("control: a measured copy with a copy that reports only output keeps the final output", () => {
    for (const order of permutations([measured, { output_tokens: 30 }])) {
      const s = codexOf(order);
      expect(outcome(s)).toEqual({ requests: 1, unmeasuredRequests: 0 });
      expect(s.outputTokens).toBe(30);
    }
  });
});
