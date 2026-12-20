import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import type { CacheDiagnosis, GenerationStatus, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Seventh review, N16: a generation the provider did not complete carries preliminary counters.
 * The open-time re-evaluation already treats its loss as unknown, a zero included, but a turn
 * recorded live kept its $0 (and a confirmed COMPACTED), so the same turn read differently before
 * and after a reopen. Live recording now applies the same rule.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function fileStore(): { store: KvStore; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r7-gen-"));
  const path = join(dir, "kv.db");
  const store = new KvStore(path);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => { try { store.close(); } catch { /* closed */ } });
  store.createSession({ id: "s", label: "s", healed: false });
  return { store, path };
}

const usage = (prompt: number, read: number, write = 0): TokenUsage => ({
  inputTokens: prompt - read - write,
  cacheReadTokens: read,
  cacheWriteTokens: write,
  outputTokens: 0,
  totalPromptTokens: prompt,
  usageAvailable: true,
  reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true },
});

function turn(
  turnIndex: number,
  opts: { provider?: ProviderKind; model?: string; usage?: TokenUsage; generationStatus?: GenerationStatus; diagnosis?: Partial<CacheDiagnosis> } = {}
): Omit<TurnRecord, "id"> {
  const u = opts.usage ?? usage(10_000, turnIndex === 1 ? 0 : 9_000);
  const provider = opts.provider ?? "anthropic";
  return {
    sessionId: "s", turnIndex, timestampMs: 1_766_000_000_000 + turnIndex * 1_000, provider,
    endpoint: provider === "anthropic" ? "/v1/messages" : "/v1/chat/completions",
    model: opts.model ?? "claude-sonnet-4-5", statusCode: 200, latencyMs: 30, healed: false, healChanges: [], usage: u, costUsd: null,
    generationStatus: opts.generationStatus,
    diagnosis: {
      kind: turnIndex === 1 ? "FIRST_TURN" : "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "",
      wastedUsd: 0, wastedTokens: 0, cacheHitRate: u.cacheReadTokens / u.totalPromptTokens, prevTurnIndex: turnIndex === 1 ? null : turnIndex - 1,
      ...opts.diagnosis,
    },
    rawRequestBody: JSON.stringify({ model: "claude-sonnet-4-5", system: "sys", messages: [{ role: "user", content: `turn ${turnIndex}` }] }),
  };
}

/** The diagnoses as stored, then again after the open-time cost pass re-evaluates every row. */
function beforeAndAfterReprice(store: KvStore, path: string): { live: CacheDiagnosis[]; repriced: CacheDiagnosis[] } {
  const live = store.getSessionTurnSummaries("s").map((t) => t.diagnosis);
  store.close();
  const db = new DatabaseSync(path);
  db.exec("UPDATE turns SET cost_version = NULL");
  db.close();
  const reopened = new KvStore(path);
  cleanups.push(() => { try { reopened.close(); } catch { /* closed */ } });
  return { live, repriced: reopened.getSessionTurnSummaries("s").map((t) => t.diagnosis) };
}

describe("N16: an incomplete generation has no known loss, a zero included", () => {
  for (const generationStatus of ["provider_error", "unterminated"] as const) {
    it(`${generationStatus}: the reviewer's stream (9,000 cached tokens, then an error) is recorded with an unknown loss`, () => {
      const { store, path } = fileStore();
      store.getLiveSessionSummary("s");
      store.recordTurn(turn(1));
      const saved = store.recordTurn(turn(2, { usage: usage(9_020, 9_000), generationStatus }));
      expect(saved.diagnosis.wastedUsd).toBeNull();
      expect(saved.diagnosis.cacheHitRate).toBeNull();
      for (const s of [store.getSessionSummary("s")!, store.getLiveSessionSummary("s")!, store.listSessions()[0]]) {
        // Unknown, not a measured $0.
        expect(s.totalWastedUsd).toBeNull();
        expect(s.knownWastedUsd).toBe(0);
        expect(s.unpricedWasteTurnCount).toBe(0);
        expect(s.breakCount).toBe(0);
      }
      // The turn reads the same after the open-time pass re-evaluates it.
      const { live, repriced } = beforeAndAfterReprice(store, path);
      expect(live[1].wastedUsd).toBeNull();
      expect(repriced).toEqual(live);
    });
  }

  it("a complete generation keeps its measured $0", () => {
    const { store, path } = fileStore();
    store.recordTurn(turn(1));
    const saved = store.recordTurn(turn(2));
    expect(saved.diagnosis.wastedUsd).toBe(0);
    expect(store.getSessionSummary("s")!.totalWastedUsd).toBe(0);
    const { live, repriced } = beforeAndAfterReprice(store, path);
    expect(repriced).toEqual(live);
  });

  it("local inference: an incomplete generation is no measurement either, live and re-evaluated alike", () => {
    const { store, path } = fileStore();
    store.recordTurn(turn(1, { provider: "local-openai", model: "llama-3" }));
    const saved = store.recordTurn(turn(2, { provider: "local-openai", model: "llama-3", generationStatus: "unterminated" }));
    expect(saved.diagnosis.wastedUsd).toBeNull();
    const { live, repriced } = beforeAndAfterReprice(store, path);
    expect(repriced).toEqual(live);
  });
});

describe("N16: an incomplete generation confirms no compaction", () => {
  const compacted: Partial<CacheDiagnosis> = {
    kind: "COMPACTED",
    wastedTokens: 3_000,
    wastedUsd: 0.0101,
    summary: "Context compacted (12 → 2 messages).",
    compaction: {
      messagesBefore: 12, messagesAfter: 2, keptMessages: 0, replacedMessages: 12, keptPrefixTokens: 8_000, uncachedTokens: 3_000,
      cacheWriteTokens: 2_900, prefixService: "served", rewrittenTokens: 3_000, recacheUsd: 0.0101, confidence: "confirmed", expected: true,
    },
  };

  it("the errored compaction stream is a possible compaction with nothing counted", () => {
    const { store } = fileStore();
    store.getLiveSessionSummary("s");
    store.recordTurn(turn(1));
    const saved = store.recordTurn(turn(2, { usage: usage(11_000, 8_000, 2_900), generationStatus: "provider_error", diagnosis: compacted }));
    expect(saved.diagnosis.kind).toBe("NONE");
    expect(saved.diagnosis.wastedTokens).toBe(0);
    expect(saved.diagnosis.wastedUsd).toBeNull();
    expect(saved.diagnosis.compaction).toMatchObject({
      confidence: "possible", expected: false, recacheUsd: null, evidenceGaps: [], prefixService: "unknown", messagesBefore: 12, messagesAfter: 2,
    });
    expect(saved.diagnosis.summary).toMatch(/Possible context compaction/);
    expect(saved.diagnosis.summary).toMatch(/did not complete/);
    expect(saved.diagnosis.summary).not.toMatch(/^Context compacted/);
    for (const s of [store.getSessionSummary("s")!, store.getLiveSessionSummary("s")!]) {
      expect(s).toMatchObject({ compactionCount: 0, breakCount: 0, totalWastedTokens: 0 });
      expect(s.compactionRecacheUsd ?? 0).toBe(0);
    }
    expect(store.getSessionTurnSummaries("s")[1].diagnosis).toEqual(saved.diagnosis);
  });

  it("a confirmed compaction an earlier build stored on a failed generation reads as a possible one, turn and summary alike", () => {
    const { store, path } = fileStore();
    store.recordTurn(turn(1));
    store.recordTurn(turn(2, { usage: usage(11_000, 8_000, 2_900), diagnosis: compacted }));
    expect(store.getSessionSummary("s")!.compactionCount).toBe(1);
    store.close();
    const db = new DatabaseSync(path);
    db.exec("UPDATE turns SET generation_status = 'provider_error' WHERE turn_index = 2");
    db.close();
    const reopened = new KvStore(path);
    cleanups.push(() => { try { reopened.close(); } catch { /* closed */ } });
    const d = reopened.getSessionTurnSummaries("s")[1].diagnosis;
    expect(d).toMatchObject({ kind: "NONE", wastedTokens: 0, wastedUsd: null });
    expect(d.compaction).toMatchObject({ confidence: "possible", expected: false, recacheUsd: null, prefixService: "unknown" });
    for (const s of [reopened.getSessionSummary("s")!, reopened.getLiveSessionSummary("s")!, reopened.listSessions()[0]]) {
      expect(s).toMatchObject({ compactionCount: 0, breakCount: 0, totalWastedTokens: 0 });
      // The failed turn's loss is unknown, so the session total is too: not a known $0.
      expect(s.totalWastedUsd).toBeNull();
      expect(s.knownWastedUsd).toBe(0);
    }
  });

  it("the same diagnosis on a complete generation stays a confirmed compaction", () => {
    const { store } = fileStore();
    store.recordTurn(turn(1));
    const saved = store.recordTurn(turn(2, { usage: usage(11_000, 8_000, 2_900), diagnosis: compacted }));
    expect(saved.diagnosis.kind).toBe("COMPACTED");
    expect(saved.diagnosis.compaction).toMatchObject({ confidence: "confirmed", expected: true });
    expect(store.getSessionSummary("s")!.compactionCount).toBe(1);
  });
});
