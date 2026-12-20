import { describe, expect, it } from "vitest";
import {
  compactionRecacheLabel,
  locationUnavailableNote,
  turnCostLabel,
  turnKindLabel,
} from "../ui/src/labels.js";
import type { CacheDiagnosis, SessionSummary, TurnSummary } from "../src/types.js";

function turn(over: Partial<TurnSummary> = {}, d: Partial<CacheDiagnosis> = {}): TurnSummary {
  return {
    id: 1,
    sessionId: "s",
    turnIndex: 3,
    timestampMs: 0,
    provider: "openai",
    endpoint: "/v1/responses",
    model: "gpt-5.4",
    statusCode: 200,
    latencyMs: 100,
    healed: false,
    healChanges: [],
    usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 1 },
    costUsd: 0.0123,
    costStatus: "priced",
    ...over,
    diagnosis: {
      kind: "UNKNOWN",
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "",
      wastedUsd: 0,
      cacheHitRate: 0,
      ...d,
    },
  };
}

type RecacheFields = Pick<SessionSummary, "compactionCount" | "compactionRecacheUsd" | "compactionRecacheTokens">;
const recache = (over: Partial<RecacheFields>): RecacheFields => ({
  compactionCount: 1,
  compactionRecacheUsd: 0,
  compactionRecacheTokens: 0,
  ...over,
});

describe("location unavailable reasons", () => {
  it("names server-side history as not byte-comparable, not as a missing body", () => {
    const note = locationUnavailableNote("server_side_history");
    expect(note.title).toBe("Server-side history (Responses API): not byte-comparable");
    expect(note.detail).not.toMatch(/body was not available/);
    expect(note.detail).toMatch(/previous_response_id/);
  });

  it("keeps the missing-body wording for the body reasons", () => {
    expect(locationUnavailableNote("pruned").title).toMatch(/Break location unavailable/);
    expect(locationUnavailableNote("pruned").detail).toMatch(/kvdiff prune/);
    expect(locationUnavailableNote("restarted").detail).toMatch(/request body was not available/);
  });
});

describe("baseline unreliable", () => {
  it("a first turn without a proven parent is not called a warm-up", () => {
    expect(turnKindLabel(turn({}, { kind: "FIRST_TURN", baselineUnreliable: true }))).toBe("No reliable comparison turn");
    expect(turnKindLabel(turn({}, { kind: "FIRST_TURN" }))).toBe("Warm-up");
    expect(turnKindLabel(turn({ healed: true }, { kind: "NONE" }))).toBe("Healed");
  });
});

describe("approximate turn cost", () => {
  it("marks a cost resting on assumptions as approximate and lists the reasons", () => {
    const c = turnCostLabel(turn({ costUncertainReasons: ["CACHE_WRITE_UNREPORTED", "CONTEXT_TIER_INDETERMINATE"] }));
    expect(c.text).toBe("~$0.0123");
    expect(c.note).toBe("approximate: cache-write premium not reported · prompt-length price tier uncertain");
  });

  it("a cost without assumptions stays exact", () => {
    expect(turnCostLabel(turn())).toEqual({ text: "$0.0123", note: null });
  });
});

describe("compaction re-cache is shown apart from the loss to misses", () => {
  it("states the dollars as an expected re-cache", () => {
    expect(compactionRecacheLabel(recache({ compactionRecacheUsd: 0.0164, compactionRecacheTokens: 5_000 }))).toBe(
      "+ $0.0164 compaction re-cache (expected)"
    );
  });

  it("says unknown when the re-cache price is unknown", () => {
    expect(compactionRecacheLabel(recache({ compactionRecacheUsd: null, compactionRecacheTokens: 5_000 }))).toBe(
      "+ unknown compaction re-cache (expected)"
    );
  });

  it("falls back to tokens for a $0 (local) re-cache and is absent without compactions", () => {
    expect(compactionRecacheLabel(recache({ compactionRecacheUsd: 0, compactionRecacheTokens: 5_000 }))).toBe(
      "+ 5,000 tok compaction re-cache (expected)"
    );
    expect(compactionRecacheLabel(recache({ compactionCount: 0 }))).toBeNull();
  });
});
