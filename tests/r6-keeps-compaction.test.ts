import { describe, expect, it } from "vitest";
import { keepsCompactionComparison } from "../src/store.js";
import type { CacheDiagnosis, CompactionEvidenceGap } from "../src/types.js";

/** Sixth review, S03: only "the prefix was not served" as the sole gap keeps a provisional comparison. */

function possible(evidenceGaps: CompactionEvidenceGap[] | undefined): CacheDiagnosis {
  return {
    kind: "HISTORY_MUTATED", byteOffset: 0, jsonPath: "$.messages[0]", prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0.5,
    compaction: {
      messagesBefore: 20, messagesAfter: 1, keptMessages: 0, replacedMessages: 20, keptPrefixTokens: 1, rewrittenTokens: 1, recacheUsd: null,
      confidence: "possible", expected: false, ...(evidenceGaps ? { evidenceGaps } : {}),
    },
  };
}

describe("S03: keepsCompactionComparison", () => {
  it("rejects absent and empty gap lists", () => {
    expect(keepsCompactionComparison(possible(undefined))).toBe(false);
    expect(keepsCompactionComparison(possible([]))).toBe(false);
  });
  it("keeps exactly one prefix_not_served gap, and nothing else", () => {
    expect(keepsCompactionComparison(possible(["prefix_not_served"]))).toBe(true);
    expect(keepsCompactionComparison(possible(["prefix_not_served", "no_summary_marker"]))).toBe(false);
    expect(keepsCompactionComparison(possible(["prefix_not_served", "prefix_not_served"]))).toBe(false);
    expect(keepsCompactionComparison(possible(["context_changed"]))).toBe(false);
  });
});
