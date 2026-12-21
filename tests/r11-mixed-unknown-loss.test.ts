import { describe, expect, it } from "vitest";
import { formatSessionWasted } from "../src/cli.js";
import { sessionWastedLabel } from "../src/report/measure-labels.js";

/*
 * Neon R11 and Astra 8A04: a session can have unpriced misses and, besides them, turns whose loss
 * is unknown for another reason (a failed or unmeasured generation). Every label must keep both
 * counts: the token-only and the wholly unpriced branches dropped the second one.
 */

const base = { totalWastedUsd: null, totalWastedTokens: 0 } as const;

describe("sessionWastedLabel keeps both unknown-loss counts", () => {
  it("token figure with unpriced misses and an unmeasured turn (known $0)", () => {
    const l = sessionWastedLabel({ ...base, knownWastedUsd: 0, totalWastedTokens: 9000, unpricedWasteTurnCount: 2, wasteUnknownTurnCount: 3 });
    expect(l.value).toBe("9,000 tok");
    expect(l.unpricedNote).toBe("price unknown for 2 misses + 1 turn unmeasured or unpriced");
  });

  it("token figure with unpriced misses and an unmeasured turn (known null)", () => {
    const l = sessionWastedLabel({ ...base, knownWastedUsd: null, totalWastedTokens: 4000, unpricedWasteTurnCount: 1, wasteUnknownTurnCount: 2 });
    expect(l.unpricedNote).toBe("price unknown for 1 miss + 1 turn unmeasured or unpriced");
  });

  it("wholly unpriced misses with no token figure and an unmeasured turn", () => {
    const l = sessionWastedLabel({ ...base, knownWastedUsd: null, unpricedWasteTurnCount: 1, wasteUnknownTurnCount: 3 });
    expect(l.value).toBe("Price unknown");
    expect(l.unpricedNote).toBe("1 miss without a known price + 2 turns unmeasured or unpriced");
  });

  it("no loss figure at all, but turns unmeasured", () => {
    const l = sessionWastedLabel({ ...base, knownWastedUsd: null, unpricedWasteTurnCount: 0, wasteUnknownTurnCount: 2 });
    expect(l.value).toBe("n/a");
    expect(l.unpricedNote).toBe("No turn has a known loss figure (+ 2 turns unmeasured or unpriced)");
  });

  it("controls: positive known dollars, and nothing unknown", () => {
    expect(
      sessionWastedLabel({ ...base, knownWastedUsd: 0.41, unpricedWasteTurnCount: 1, wasteUnknownTurnCount: 2 }).unpricedNote
    ).toBe("+ 1 unpriced miss + 1 turn unmeasured or unpriced");
    expect(sessionWastedLabel({ ...base, knownWastedUsd: null, totalWastedTokens: 4000, unpricedWasteTurnCount: 1, wasteUnknownTurnCount: 1 }).unpricedNote).toBe(
      "price unknown for 1 miss"
    );
    expect(sessionWastedLabel({ knownWastedUsd: null, totalWastedUsd: null, totalWastedTokens: 0, unpricedWasteTurnCount: 0, wasteUnknownTurnCount: 0 })).toEqual({
      value: "n/a",
      unpricedNote: "No turn has a known loss figure",
      tone: "muted",
    });
  });
});

describe("formatSessionWasted keeps both unknown-loss counts", () => {
  it("unpriced misses and an unmeasured turn with no known dollars", () => {
    expect(formatSessionWasted({ knownWastedUsd: null, totalWastedUsd: null, unpricedWasteTurnCount: 2, wasteUnknownTurnCount: 3 })).toBe(
      "price unknown (2 misses) + 1 turn unmeasured or unpriced"
    );
  });

  it("only unmeasured turns, no known dollars", () => {
    expect(formatSessionWasted({ knownWastedUsd: null, totalWastedUsd: null, unpricedWasteTurnCount: 0, wasteUnknownTurnCount: 2 })).toBe(
      "n/a (2 turns unmeasured or unpriced)"
    );
  });

  it("controls", () => {
    expect(formatSessionWasted({ knownWastedUsd: null, totalWastedUsd: null, unpricedWasteTurnCount: 1, wasteUnknownTurnCount: 1 })).toBe("price unknown (1 miss)");
    expect(formatSessionWasted({ knownWastedUsd: null, totalWastedUsd: null, unpricedWasteTurnCount: 0, wasteUnknownTurnCount: 0 })).toBe("n/a");
    expect(formatSessionWasted({ knownWastedUsd: 0, totalWastedUsd: null, unpricedWasteTurnCount: 2, wasteUnknownTurnCount: 3 })).toBe(
      "$0.0000 known + 2 unpriced misses + 1 turn unmeasured or unpriced (partial)"
    );
  });
});
