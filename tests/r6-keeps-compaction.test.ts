import { describe, expect, it } from "vitest";
import { keepsCompactionComparison } from "../src/store.js";
import type { CacheDiagnosis, CompactionEvidenceGap } from "../src/types.js";

/** Sixth review, S03: only an agent's compaction with no gap (its service unknown) keeps a provisional comparison. */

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
  it("keeps no comparison on a gap", () => {
    expect(keepsCompactionComparison(possible(["baseline_not_proven"]))).toBe(false);
    expect(keepsCompactionComparison(possible(["no_summary_marker"]))).toBe(false);
    expect(keepsCompactionComparison(possible(["context_changed"]))).toBe(false);
  });
});
