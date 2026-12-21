import { describe, expect, it } from "vitest";
import { turnLossLabel } from "../ui/src/labels.js";
import { confirmed, turn } from "./helpers/field-fixtures.js";

/*
 * Neon R10 (UI part): the inspector's loss line said "none" for a turn whose loss is unknown
 * (wastedUsd null) because its re-read count was 0: an incomplete generation, a turn with no
 * reliable comparison, and an unjudged compaction candidate. Their zero is not a measurement.
 */

const unknownLoss = { wastedUsd: null, wastedTokens: 0, byteOffset: null, jsonPath: null } as const;

describe("R10: the inspector's loss for a turn whose loss is unknown", () => {
  it("an incomplete generation", () => {
    expect(turnLossLabel(turn(4, { kind: "NONE", ...unknownLoss }, { generationStatus: "provider_error" }))).toBe("unknown");
    expect(turnLossLabel(turn(4, { kind: "FIRST_TURN", ...unknownLoss }, { generationStatus: "unterminated" }))).toBe("unknown");
  });

  it("a turn with no reliable comparison", () => {
    expect(turnLossLabel(turn(4, { kind: "FIRST_TURN", ...unknownLoss, baselineUnreliable: true }))).toBe("unknown");
  });

  it("an unjudged compaction candidate", () => {
    const d = { kind: "FIRST_TURN", ...unknownLoss, compactionCandidateRejected: { candidateTurnIndex: 3, link: "predecessor", reason: "not_judged" } } as const;
    expect(turnLossLabel(turn(4, d))).toBe("unknown");
  });

  it("controls: measured zeros stay none", () => {
    expect(turnLossLabel(turn(4, { kind: "NONE", ...unknownLoss }))).toBe("none");
    expect(turnLossLabel(turn(4, { kind: "FIRST_TURN", ...unknownLoss, wastedUsd: 0, baselineUnreliable: true }))).toBe("none");
    expect(turnLossLabel(turn(4, { kind: "NONE", ...unknownLoss, wastedUsd: 0 }, { generationStatus: "provider_error" }))).toBe("none");
  });

  it("8A06 follow-up: a bounded re-cache in the loss line is rounded up", () => {
    const d = { kind: "COMPACTED", compaction: { ...confirmed, attribution: "upper_bound", recacheUsd: 0.01644 }, wastedUsd: 0.01644 } as const;
    expect(turnLossLabel(turn(4, d))).toBe("at most $0.0165");
  });
});
