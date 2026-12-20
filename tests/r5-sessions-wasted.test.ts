import { describe, expect, it } from "vitest";
import { formatSessionWasted } from "../src/cli.js";

describe("kvdiff sessions wasted column", () => {
  it("prints zero waste without a minus sign", () => {
    // N17: the figure is a total only when the session has one (totalWastedUsd is not null).
    expect(formatSessionWasted({ knownWastedUsd: 0, totalWastedUsd: 0, unpricedWasteTurnCount: 0 })).toBe("$0.0000");
    expect(formatSessionWasted({ knownWastedUsd: 0, totalWastedUsd: null, unpricedWasteTurnCount: 2 })).toBe("$0.0000 known + 2 unpriced misses");
  });

  it("prints a loss too small to show at four places without a minus sign", () => {
    expect(formatSessionWasted({ knownWastedUsd: 0.00004, totalWastedUsd: 0.00004, unpricedWasteTurnCount: 0 })).toBe("$0.0000");
  });

  it("keeps the minus sign for a real loss", () => {
    expect(formatSessionWasted({ knownWastedUsd: 0.0123, totalWastedUsd: 0.0123, unpricedWasteTurnCount: 0 })).toBe("-$0.0123");
  });
});
