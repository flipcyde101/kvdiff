import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { CacheDiagnosis, CompactionFacts, TokenUsage } from "../src/types.js";

/**
 * Neon T07: a generation the provider did not complete has preliminary token counts, which show
 * neither that a compaction's kept part was served nor that the prompt was a cache hit. Whatever
 * kind the diagnosis has, a stored compaction note on such a turn claims no service, no re-cache
 * and no attribution, and a hit's "no loss is recorded" wording is not kept beside an unknown loss.
 */

const stores: KvStore[] = [];
afterEach(() => {
  while (stores.length) stores.pop()!.close();
});

const usage: TokenUsage = { inputTokens: 10, cacheReadTokens: 78_000, cacheWriteTokens: 190, outputTokens: 5, totalPromptTokens: 78_200 };
const facts: CompactionFacts = {
  messagesBefore: 20, messagesAfter: 1, keptMessages: 0, replacedMessages: 20, keptPrefixTokens: 78_000,
  uncachedTokens: 200, rewrittenTokens: 200, prefixService: "served", recacheUsd: null, confidence: "possible", expected: false,
};

function recordIncomplete(diagnosis: CacheDiagnosis) {
  const store = new KvStore(":memory:");
  stores.push(store);
  store.createSession({ id: "s", label: "s", healed: false });
  store.recordTurn({
    sessionId: "s", turnIndex: 1, timestampMs: 1_767_800_000_000, provider: "anthropic", endpoint: "/v1/messages",
    model: "claude-sonnet-4-5", statusCode: 200, latencyMs: 10, healed: false, healChanges: [], usage,
    generationStatus: "unterminated", diagnosis, rawRequestBody: "{}",
  });
  return { stored: store.getSessionTurns("s")[0], store };
}

describe("T07: an incomplete generation's compaction note claims nothing", () => {
  it("a hit with a structural-gap note: no served service, and no 'no loss is recorded' beside an unknown loss", () => {
    const { stored } = recordIncomplete({
      kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "",
      summary: "Cache hit (100%): prefix stayed stable. Possibly a context compaction (20 → 1 messages), but the evidence is incomplete (the tools or system prompt changed too), so it is not treated as one; the cache still served the prompt, so no loss is recorded.",
      wastedUsd: 0, wastedTokens: 0, cacheHitRate: 1, prevTurnIndex: 0,
      compaction: { ...facts, evidenceGaps: ["context_changed"] },
    });
    expect(stored.diagnosis.wastedUsd).toBeNull();
    expect(stored.diagnosis.compaction?.prefixService).toBe("unknown");
    expect(stored.diagnosis.summary).not.toMatch(/no loss is recorded/);
    expect(stored.diagnosis.summary).not.toMatch(/Cache hit/);
    expect(stored.diagnosis.summary).toMatch(/did not complete/);
  });

  it("a counted miss with a note keeps its kind, without a served claim", () => {
    const { stored } = recordIncomplete({
      kind: "HISTORY_MUTATED", byteOffset: 10, jsonPath: "$.messages[0]", prevSnippet: "", currSnippet: "", summary: "miss",
      wastedUsd: 0.01, wastedTokens: 200, cacheHitRate: 0.9, prevTurnIndex: 0,
      compaction: { ...facts, evidenceGaps: ["no_summary_marker"] },
    });
    expect(stored.diagnosis.kind).toBe("HISTORY_MUTATED");
    expect(stored.diagnosis.compaction?.prefixService).toBe("unknown");
  });

  it("a downgraded confirmed compaction drops its attribution", () => {
    const { stored } = recordIncomplete({
      kind: "COMPACTED", byteOffset: 10, jsonPath: "$.messages[0]", prevSnippet: "", currSnippet: "", summary: "compacted",
      wastedUsd: 0.01, wastedTokens: 200, cacheHitRate: 0.9, prevTurnIndex: 0,
      compaction: { ...facts, confidence: "confirmed", expected: true, attribution: "upper_bound", recacheUsd: 0.01 },
    });
    expect(stored.diagnosis.kind).toBe("NONE");
    expect(stored.diagnosis.compaction).not.toHaveProperty("attribution");
    expect(stored.diagnosis.compaction).toMatchObject({ confidence: "possible", prefixService: "unknown", recacheUsd: null, evidenceGaps: [] });
  });

  it("control: a complete generation keeps its note as diagnosed", () => {
    const store = new KvStore(":memory:");
    stores.push(store);
    store.createSession({ id: "s", label: "s", healed: false });
    store.recordTurn({
      sessionId: "s", turnIndex: 1, timestampMs: 1_767_800_000_000, provider: "anthropic", endpoint: "/v1/messages",
      model: "claude-sonnet-4-5", statusCode: 200, latencyMs: 10, healed: false, healChanges: [], usage,
      diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "Cache hit (100%).", wastedUsd: 0, wastedTokens: 0, cacheHitRate: 1, prevTurnIndex: 0, compaction: { ...facts, evidenceGaps: ["context_changed"] } },
      rawRequestBody: "{}",
    });
    const t = store.getSessionTurns("s")[0];
    expect(t.diagnosis.wastedUsd).toBe(0);
    expect(t.diagnosis.compaction?.prefixService).toBe("served");
  });
});
