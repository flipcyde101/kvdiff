import { describe, expect, it } from "vitest";
import { createUsageAccumulator } from "../src/proxy/sse.js";

/** Fourth review, M3: the [DONE] sentinel does not bypass the requested-choice count. */

const chunk = (index: number, finish: string | null) => ({ choices: [{ index, delta: finish ? {} : { content: `c${index}` }, finish_reason: finish }] });

function outcome(n: number | undefined, events: unknown[], done: boolean) {
  const acc = createUsageAccumulator("openai");
  if (n !== undefined) acc.expectChoices?.(n);
  for (const ev of events) acc.push(ev);
  if (done) acc.markDone();
  return acc.outcome();
}

describe("M3: [DONE] completes a stream only when every requested choice appeared", () => {
  it("n=2, only choice 0 completed, then [DONE]: unterminated", () => {
    expect(outcome(2, [chunk(0, null), chunk(0, "stop")], true).terminal).toBe(false);
  });

  it("n=2, both choices appeared, then [DONE]: complete", () => {
    expect(outcome(2, [chunk(0, null), chunk(1, null), chunk(0, "stop"), chunk(1, "stop")], true).terminal).toBe(true);
  });

  it("single choice, [DONE]: complete as before", () => {
    expect(outcome(undefined, [chunk(0, null)], true).terminal).toBe(true);
  });

  it("a Responses terminal event still completes regardless of choices", () => {
    expect(outcome(2, [{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } }], false).terminal).toBe(true);
  });
});
