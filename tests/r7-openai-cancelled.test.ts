import { describe, expect, it } from "vitest";
import { createOpenAiUsageAccumulator } from "../src/providers/openai.js";

/**
 * Seventh review, N30: a buffered Responses object with status "cancelled" is a provider error, but
 * the same outcome in a stream (a response.cancelled event) was not recognized: the stream ended
 * without a terminal event and the turn read as "unterminated", a cut-off stream.
 */

function outcome(events: unknown[]) {
  const acc = createOpenAiUsageAccumulator();
  for (const ev of events) acc.push(ev);
  return acc.outcome();
}

const created = { type: "response.created", response: { id: "resp_1", status: "in_progress" } };

describe("N30: a cancelled Responses stream is a provider error, like the buffered response", () => {
  it("response.cancelled ends the generation as a provider error", () => {
    expect(outcome([created, { type: "response.cancelled", response: { id: "resp_1", status: "cancelled" } }])).toEqual({
      terminal: false,
      providerError: "response.cancelled",
    });
  });

  it("the other spelling is the same event", () => {
    expect(outcome([created, { type: "response.canceled", response: { status: "canceled" } }]).providerError).toBe("response.cancelled");
  });

  it("an error reported before the cancellation keeps its own label", () => {
    const failed = { type: "response.failed", response: { error: { code: "server_error" } } };
    expect(outcome([created, failed, { type: "response.cancelled", response: { status: "cancelled" } }]).providerError).toBe("server_error");
  });

  it("the other terminal events are unchanged", () => {
    expect(outcome([created, { type: "response.completed", response: { status: "completed" } }])).toEqual({ terminal: true, providerError: null });
    expect(outcome([created, { type: "response.incomplete", response: { status: "incomplete" } }])).toEqual({ terminal: true, providerError: null });
    expect(outcome([created])).toEqual({ terminal: false, providerError: null });
    expect(outcome([created, { type: "response.failed", response: { error: { code: "server_error" } } }]).providerError).toBe("server_error");
  });
});
