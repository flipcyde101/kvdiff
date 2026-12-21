import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import { evaluateCiGates } from "../src/cli.js";
import { formatExitSummary, formatTurnLine } from "../src/launcher/hud.js";
import type { CacheBreakKind, CacheDiagnosis, GenerationStatus, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function memStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  return store;
}

const usage = (prompt: number, read: number, extra: Partial<TokenUsage> = {}): TokenUsage => ({
  inputTokens: prompt - read,
  cacheReadTokens: read,
  cacheWriteTokens: 0,
  outputTokens: 100,
  totalPromptTokens: prompt,
  usageAvailable: true,
  reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true },
  ...extra,
});

function turn(
  sessionId: string,
  turnIndex: number,
  opts: {
    provider?: ProviderKind;
    model?: string;
    usage?: TokenUsage;
    kind?: CacheBreakKind;
    wastedUsd?: number | null;
    wastedTokens?: number;
    generationStatus?: GenerationStatus;
    diagnosis?: Partial<CacheDiagnosis>;
  } = {}
): Omit<TurnRecord, "id"> {
  const u = opts.usage ?? usage(10_000, turnIndex === 1 ? 0 : 9_000);
  return {
    sessionId,
    turnIndex,
    timestampMs: 1_766_000_000_000 + turnIndex * 1_000,
    provider: opts.provider ?? "openai",
    endpoint: "/v1/chat/completions",
    model: opts.model ?? "gpt-5.4",
    statusCode: 200,
    latencyMs: 30,
    healed: false,
    healChanges: [],
    usage: u,
    costUsd: null,
    generationStatus: opts.generationStatus,
    diagnosis: {
      kind: opts.kind ?? (turnIndex === 1 ? "FIRST_TURN" : "NONE"),
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "",
      wastedUsd: opts.wastedUsd === undefined ? 0 : opts.wastedUsd,
      wastedTokens: opts.wastedTokens ?? 0,
      cacheHitRate: u.totalPromptTokens > 0 ? u.cacheReadTokens / u.totalPromptTokens : 0,
      ...opts.diagnosis,
    },
    rawRequestBody: `{"messages":[{"role":"user","content":"${turnIndex}"}]}`,
  };
}

describe("N04: failed or unterminated generations are not measurements", () => {
  function session(): KvStore {
    const store = memStore();
    store.createSession({ id: "g", label: "g", healed: false });
    store.getLiveSessionSummary("g");
    store.recordTurn(turn("g", 1));
    store.recordTurn(turn("g", 2)); // 9k of 10k read: 90%
    // Preliminary counters from a stream that failed: a miss with a known-looking price.
    store.recordTurn(turn("g", 3, { usage: usage(50_000, 0), kind: "HISTORY_MUTATED", wastedUsd: 0.1, wastedTokens: 10_000, generationStatus: "provider_error" }));
    store.recordTurn(turn("g", 4, { usage: usage(50_000, 0), kind: "TTL_EXPIRED", wastedUsd: 0.1, wastedTokens: 10_000, generationStatus: "unterminated" }));
    return store;
  }

  it("records them with unknown cost and unknown waste", () => {
    const store = session();
    const turns = store.getSessionTurnSummaries("g");
    expect(turns[2]).toMatchObject({ generationStatus: "provider_error", costStatus: "unmeasured", costUsd: null });
    expect(turns[3]).toMatchObject({ generationStatus: "unterminated", costStatus: "unmeasured", costUsd: null });
    expect(turns[2].diagnosis.wastedUsd).toBeNull();
  });

  it("keeps them out of hit rate, breaks, wasted tokens and gates (SQL and incremental)", () => {
    const store = session();
    for (const s of [store.getSessionSummary("g")!, store.getLiveSessionSummary("g")!, store.listSessions()[0]]) {
      expect(s.hitRateTurnCount).toBe(1);
      expect(s.weightedCacheHitRate).toBeCloseTo(0.9, 10);
      expect(s.breakCount).toBe(0);
      expect(s.totalWastedTokens).toBe(0);
      expect(s.pricedTurnCount).toBe(2);
      expect(s.totalCostUsd).toBeNull();
      expect(s.totalWastedUsd).toBeNull();
      expect(evaluateCiGates(s, { failOnBreak: true, minHitRate: 80 }).status).toBe("passed");
    }
  });

  it("keeps them out of the exit summary's hit rate and break list", () => {
    const store = session();
    const summary = formatExitSummary(store.getSessionTurnSummaries("g"), "ui");
    expect(summary).toContain("Weighted Cache Hit: 90%");
    expect(summary).not.toContain("Worst break");
    expect(formatTurnLine(store.getSessionTurnSummaries("g")[2])).toContain("generation provider_error");
  });
});

describe("M5: a zero-token denominator is not a hit rate", () => {
  it("a measured-looking zero-prompt turn gives no hit rate instead of a numeric fallback", () => {
    const store = memStore();
    store.createSession({ id: "z", label: "z", healed: false });
    store.getLiveSessionSummary("z");
    store.recordTurn(turn("z", 1, { usage: usage(0, 0) }));
    store.recordTurn(turn("z", 2, { usage: usage(0, 0), diagnosis: { cacheHitRate: 1 } }));
    for (const s of [store.getSessionSummary("z")!, store.getLiveSessionSummary("z")!]) {
      expect(s.weightedCacheHitRate).toBeNull();
      expect(s.avgCacheHitRate).toBeNull();
      expect(s.hitRateTurnCount).toBe(0);
    }
    expect(formatExitSummary(store.getSessionTurnSummaries("z"), "ui")).toContain("Weighted Cache Hit: n/a");
  });
});

describe("H3: an entirely unmeasured session never prints a $0.00 loss", () => {
  it("says the waste is unknown per turn and at exit", () => {
    const store = memStore();
    store.createSession({ id: "un", label: "un", healed: false });
    const unmeasured: TokenUsage = { ...usage(0, 0), usageAvailable: false, reported: { prompt: false, cacheRead: false, cacheWrite: false, output: true } };
    const t1 = store.recordTurn(turn("un", 1, { usage: unmeasured, kind: "USAGE_UNAVAILABLE", wastedUsd: null }));
    store.recordTurn(turn("un", 2, { usage: unmeasured, kind: "USAGE_UNAVAILABLE", wastedUsd: null }));
    const summary = formatExitSummary(store.getSessionTurnSummaries("un"), "ui");
    expect(summary).not.toContain("$0.00");
    expect(summary).toContain("Wasted: unknown (2 turns unmeasured or unpriced)");
    expect(formatTurnLine(t1)).not.toContain("$0.00");
  });

  it("an unpriced miss line names the unknown dollar loss", () => {
    const store = memStore();
    const t = store.recordTurn(turn("up", 2, { model: "mystery-model", kind: "HISTORY_MUTATED", wastedUsd: null, wastedTokens: 9_000 }));
    expect(formatTurnLine(t)).toContain("wasted price unknown");
  });
});

describe("H3 / N06: a known subtotal is labelled partial, and estimated prices say so", () => {
  it("a $0 warm-up beside a failed and an unmeasured generation is not an unqualified $0.00", () => {
    const store = memStore();
    store.createSession({ id: "mx", label: "mx", healed: false });
    store.recordTurn(turn("mx", 1));
    store.recordTurn(turn("mx", 2, { generationStatus: "provider_error", wastedUsd: null }));
    const unmeasured: TokenUsage = { ...usage(0, 0), usageAvailable: false, reported: { prompt: false, cacheRead: false, cacheWrite: false, output: true } };
    store.recordTurn(turn("mx", 3, { usage: unmeasured, kind: "USAGE_UNAVAILABLE", wastedUsd: null }));
    expect(store.getSessionSummary("mx")!.totalWastedUsd).toBeNull();
    const summary = formatExitSummary(store.getSessionTurnSummaries("mx"), "ui");
    expect(summary).not.toMatch(/Wasted: \$0\.00(?! known)/);
    expect(summary).toContain("Wasted: $0.00 known + 2 turns unmeasured or unpriced (partial)");
  });

  it("an estimate resting on an assumption is marked in the spend and on the turn line", () => {
    const store = memStore();
    const t = store.recordTurn(
      turn("es", 2, { provider: "anthropic", model: "claude-sonnet-4-5", usage: usage(71_000, 10_000, { cacheWriteTokens: 60_000, cacheWrite5mTokens: 20_000, cacheWrite1hTokens: 80_000 }) })
    );
    expect(t.costUncertainReasons?.length).toBeGreaterThan(0);
    expect(formatExitSummary(store.getSessionTurnSummaries("es"), "ui")).toContain("(estimated: 1 turn rests on an assumption)");
    expect(formatTurnLine(t)).toContain("estimated");
  });
});

describe("Compaction re-cache is reported apart from the loss to misses", () => {
  it("keeps COMPACTED out of wasted dollars and tokens and exposes it separately (SQL and incremental)", () => {
    const store = memStore();
    store.createSession({ id: "c", label: "c", healed: false });
    store.getLiveSessionSummary("c");
    store.recordTurn(turn("c", 1));
    store.recordTurn(turn("c", 2, { kind: "TOOL_REORDER", wastedUsd: 0.3767, wastedTokens: 50_000 }));
    store.recordTurn(
      turn("c", 3, {
        kind: "COMPACTED",
        wastedUsd: 0.0164,
        wastedTokens: 6_500,
        diagnosis: {
          compaction: { messagesBefore: 20, messagesAfter: 2, keptMessages: 0, replacedMessages: 20, keptPrefixTokens: 1_000, rewrittenTokens: 6_500, recacheUsd: 0.0164, expected: true },
        },
      })
    );
    for (const s of [store.getSessionSummary("c")!, store.getLiveSessionSummary("c")!, store.listSessions()[0]]) {
      expect(s.knownWastedUsd).toBeCloseTo(0.3767, 10);
      expect(s.totalWastedUsd).toBeCloseTo(0.3767, 10);
      expect(s.totalWastedTokens).toBe(50_000);
      expect(s.compactionCount).toBe(1);
      expect(s.compactionRecacheUsd).toBeCloseTo(0.0164, 10);
      expect(s.compactionRecacheTokens).toBe(6_500);
    }
    expect(formatExitSummary(store.getSessionTurnSummaries("c"), "ui")).toContain("Wasted: $0.38");
  });

  it("an unpriced compaction has an unknown re-cache price but leaves the loss total known", () => {
    const store = memStore();
    store.recordTurn(turn("cu", 1, { model: "mystery-model" }));
    store.recordTurn(turn("cu", 2, { model: "mystery-model", kind: "COMPACTED", wastedUsd: null, wastedTokens: 6_500 }));
    const s = store.getSessionSummary("cu")!;
    expect(s.compactionRecacheUsd).toBeNull();
    expect(s.compactionRecacheTokens).toBe(6_500);
    expect(s.totalWastedUsd).toBe(0);
    expect(s.unpricedWasteTurnCount).toBe(0);
  });
});
