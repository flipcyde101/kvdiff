import { describe, expect, it } from "vitest";
import type { TokenUsage } from "../src/types.js";
import { openStore, useCleanups } from "./helpers/cleanup.js";
import { body, confirmedCompactionDb, currBody, expectOrdinary, fits, history, kept, system, usage } from "./helpers/recorded-compaction.js";

/**
 * Astra B11-01: re-checking a compaction an earlier 0.2 development build confirmed told apart only
 * "still confirmed" and "not". When this build's checks find the two requests are not structured as
 * a compaction (a structural gap such as a changed system prompt, or no compaction shape at all),
 * the row became a possible compaction with the old, empty gap list, which claims every structural
 * check passed, and an unknown loss. It is now an ordinary history change: the gaps found are kept
 * (no note at all without a shape) and its loss is rebuilt from the baseline's prompt, like a 0.1.x
 * compaction recorded under the earlier rule. A service-only failure is still a possible compaction.
 */

const cleanups = useCleanups();
const devDb = (curr: TokenUsage, opts?: { currBody?: string; attribution?: string }) => confirmedCompactionDb(cleanups, curr, opts);
const open = (path: string) => openStore(cleanups, path);

describe("B11-01: a structural mismatch found on re-check is an ordinary history change", () => {
  it("a changed system prompt keeps its context_changed gap", () => {
    const changed = JSON.stringify({ ...currBody, system: system + " Prefer small commits." });
    expectOrdinary(cleanups, devDb(usage(kept, fits), { currBody: changed, attribution: "upper_bound" }), ["context_changed"]);
  });

  it("requests with no compaction shape carry no compaction note", () => {
    const longer = JSON.stringify(body(history(18)));
    expectOrdinary(cleanups, devDb(usage(kept, fits), { currBody: longer }), null);
  });

  it("control: a service-only failure is still a possible compaction with an unknown loss and no gaps", () => {
    const store = open(devDb(usage(kept, fits + 1)));
    const t = store.getSessionTurns("p")[1];
    expect(t.diagnosis.kind).toBe("NONE");
    expect(t.diagnosis.wastedUsd).toBeNull();
    expect(t.diagnosis.compaction).toMatchObject({ confidence: "possible", evidenceGaps: [] });
  });
});
