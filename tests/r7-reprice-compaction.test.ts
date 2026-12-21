import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import { detectCompaction } from "../src/diff/compaction.js";
import { estimateCost } from "../src/pricing.js";
import type { CacheDiagnosis, TokenUsage, TurnRecord } from "../src/types.js";
import { DEMO_SUMMARY_DETAIL, DEMO_SYSTEM, DEMO_TOOLS } from "./helpers/compaction-sizes.js";

/**
 * Seventh review, N35.
 * 1. The open-time cost pass recomputed a confirmed compaction's wastedUsd and left
 *    compaction.recacheUsd, the same figure, at the old price.
 * 2. The canonical text of a request's tools and system prompt was built on a plain object, where
 *    assigning a "__proto__" key sets the prototype instead of a property: that key vanished, so a
 *    change under it was not seen and its bytes were missing from the kept part's upper bound.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe("N35: a repriced compaction keeps one re-cache figure", () => {
  const usage: TokenUsage = {
    inputTokens: 160, cacheReadTokens: 78_000, cacheWriteTokens: 4_640, outputTokens: 520, totalPromptTokens: 82_800,
    usageAvailable: true, reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true },
  };
  const stale = 9.99;
  const compacted: CacheDiagnosis = {
    kind: "COMPACTED", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "Context compacted (16 → 2 messages).",
    wastedUsd: stale, wastedTokens: 4_800, cacheHitRate: 78_000 / 82_800, prevTurnIndex: 1,
    compaction: {
      messagesBefore: 16, messagesAfter: 2, keptMessages: 0, replacedMessages: 16, keptPrefixTokens: 78_000, uncachedTokens: 4_800,
      cacheWriteTokens: 4_640, prefixService: "served", rewrittenTokens: 4_800, recacheUsd: stale, confidence: "confirmed", expected: true,
    },
  };
  const turn = (turnIndex: number, diagnosis: CacheDiagnosis): Omit<TurnRecord, "id"> => ({
    sessionId: "s", turnIndex, timestampMs: 1_766_000_000_000 + turnIndex * 1_000, provider: "anthropic", endpoint: "/v1/messages",
    model: "claude-sonnet-4-5", statusCode: 200, latencyMs: 30, healed: false, healChanges: [], usage, costUsd: null, diagnosis,
    rawRequestBody: JSON.stringify({ model: "claude-sonnet-4-5", system: "sys", messages: [{ role: "user", content: `turn ${turnIndex}` }] }),
  });

  it("the open-time pass rewrites wastedUsd and compaction.recacheUsd together", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-r7-reprice-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "kv.db");
    const store = new KvStore(path);
    store.createSession({ id: "s", label: "s", healed: false });
    store.recordTurn(turn(1, { ...compacted, kind: "FIRST_TURN", wastedUsd: 0, wastedTokens: 0, compaction: undefined, prevTurnIndex: null }));
    // Requests sized like the demo, so this build's proof still confirms the compaction when the pass
    // re-evaluates it (Astra R04, historical part).
    const CC = "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below: ";
    const demo = (messages: unknown[]) => JSON.stringify({ model: "claude-sonnet-4-5", system: DEMO_SYSTEM, tools: DEMO_TOOLS, messages });
    const history = Array.from({ length: 16 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the duplicate charge race." : `Step ${i}: ran the tests again.` }));
    const db0 = (store as unknown as { db: DatabaseSync }).db;
    db0.prepare("UPDATE turns SET raw_request_body = ?, usage_json = ? WHERE turn_index = 1").run(
      demo(history),
      JSON.stringify({ ...usage, cacheReadTokens: 112_000, cacheWriteTokens: 4_640, inputTokens: 160, totalPromptTokens: 116_800 })
    );
    const saved = store.recordTurn({ ...turn(2, compacted), rawRequestBody: demo([{ role: "user", content: `${CC}a per-event lock now serializes the webhook deliveries. ${DEMO_SUMMARY_DETAIL}` }]) });
    expect(saved.diagnosis.compaction?.recacheUsd).toBe(stale);
    store.close();

    // A later price table re-evaluates every row.
    const db = new DatabaseSync(path);
    db.exec("UPDATE turns SET cost_version = NULL");
    db.close();
    const reopened = new KvStore(path);
    cleanups.push(() => reopened.close());
    const d = reopened.getSessionTurnSummaries("s")[1].diagnosis;
    const expected = estimateCost("claude-sonnet-4-5", usage, 82_800, { provider: "anthropic", atMs: 1_766_000_002_000 }).wastedUsd;
    expect(expected).toBeGreaterThan(0);
    expect(expected).not.toBe(stale);
    expect(d.kind).toBe("COMPACTED");
    expect(d.wastedUsd).toBeCloseTo(expected, 10);
    expect(d.compaction?.recacheUsd).toBe(d.wastedUsd);
    expect(reopened.getSessionSummary("s")!.compactionRecacheUsd).toBeCloseTo(expected, 10);
  });

  it("a turn without a compaction gains none, and a possible compaction has no re-cache figure and an unmeasured loss", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-r7-reprice-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "kv.db");
    const store = new KvStore(path);
    store.createSession({ id: "s", label: "s", healed: false });
    const miss: CacheDiagnosis = { ...compacted, kind: "HISTORY_MUTATED", summary: "History changed.", compaction: undefined };
    store.recordTurn(turn(1, { ...miss, kind: "FIRST_TURN", wastedUsd: 0, wastedTokens: 0, prevTurnIndex: null }));
    store.recordTurn(turn(2, miss));
    store.recordTurn(
      turn(3, { ...miss, compaction: { ...compacted.compaction!, recacheUsd: null, confidence: "possible", expected: false, evidenceGaps: ["baseline_not_proven"] } })
    );
    store.close();
    const db = new DatabaseSync(path);
    db.exec("UPDATE turns SET cost_version = NULL");
    db.close();
    const reopened = new KvStore(path);
    cleanups.push(() => reopened.close());
    const [, plain, possible] = reopened.getSessionTurnSummaries("s").map((t) => t.diagnosis);
    expect(plain.kind).toBe("HISTORY_MUTATED");
    expect(plain.wastedUsd).toBeGreaterThan(0);
    expect(plain.wastedUsd).not.toBe(stale);
    expect("compaction" in plain).toBe(false);
    // kvdiff counts no miss on a compaction (owner decision, schema 10): unmeasured, never $0.
    expect(possible.kind).toBe("NONE");
    expect(possible.wastedUsd).toBeNull();
    expect(possible.compaction?.confidence).toBe("possible");
    expect(possible.compaction?.recacheUsd).toBeNull();
  });
});

describe("N35: a \"__proto__\" key is part of the canonical context", () => {
  const history = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: i === 0 ? "Fix the race." : `Step ${i}: ran the tests.` }));
  const summary = { role: "user", content: "This session is being continued from a previous conversation that ran out of context. The summary follows." };
  // Parsed from text, as a request body is: "__proto__" is then an ordinary own property.
  const body = (protoSchema: string, messages: unknown[]) =>
    JSON.parse(
      `{"model":"claude-sonnet-4-5","system":"sys","tools":[{"name":"t","input_schema":{"type":"object","properties":{"__proto__":${protoSchema}}}}],"messages":${JSON.stringify(messages)}}`
    ) as Record<string, unknown>;

  it("a tool schema that differs only under \"__proto__\" is a changed context", () => {
    const prev = body('{"type":"string"}', history(12));
    const same = detectCompaction("anthropic", prev, body('{"type":"string"}', [summary]))!;
    expect(same.gaps).toEqual([]);
    const changed = detectCompaction("anthropic", prev, body('{"type":"number","description":"another schema"}', [summary]))!;
    expect(changed.gaps).toContain("context_changed");
  });

  it("its bytes count toward the kept part's upper bound", () => {
    const long = `{"type":"string","description":"${"d".repeat(4_000)}"}`;
    const shape = detectCompaction("anthropic", body(long, history(12)), body(long, [summary]))!;
    expect(shape.gaps).toEqual([]);
    expect(shape.keptPrefixBytes).toBeGreaterThan(4_000);
  });
});
