import { describe, it, expect, afterEach } from "vitest";
import { KvStore } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import { evaluateCiGates, parseArgs } from "../src/cli.js";
import { formatExitSummary, formatTurnLine } from "../src/launcher/hud.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";
import { SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";
import { keptPad, prose } from "./helpers/compaction-sizes.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const model = "claude-sonnet-4-5";
const tools = [{ name: "bash_exec", description: "Run a command.", input_schema: { type: "object" } }];
/**
 * The conversation identity: Claude Code's session, the only link from a rewritten history to its
 * conversation. Seventh review, H4: this fixture sent prompt_cache_key "conv-1", which routes a
 * cache and links nothing.
 */
const KEYED = { metadata: claudeCodeMetadata(SESSION_A) };
const history = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `step ${i}` }));
// R04: the summary holds the 3,000 uncached tokens, and the system prompt the 8,000 read.
const compactedMessages = [
  { role: "user", content: `This session is being continued from a previous conversation. Summary: lock added. ${prose(3_300)}` },
  { role: "user", content: "add the test" },
];
const system = `You are Claude Code. ${keptPad(
  "anthropic",
  (pad) => [
    { model, system: `You are Claude Code. ${pad}`, tools, messages: history },
    { model, system: `You are Claude Code. ${pad}`, tools, messages: compactedMessages },
  ],
  7_900
)}`;

/** Record a request through the same baseline lineage the proxy uses. */
function record(store: KvStore, sessionId: string, body: unknown, usage: TokenUsage, atMs: number): TurnRecord {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const fp = extractConversationFingerprint("anthropic", raw);
  // The proxy hands the store its pure diagnosis, which a compaction comparison needs (S02).
  const diagnose = (prev: TurnRecord | null) =>
    diagnoseCacheBreak({
      provider: "anthropic",
      prevTurn: prev,
      currBody: raw,
      currModel: model,
      currTimestampMs: atMs,
      currRequestStartMs: atMs,
      currUsage: usage,
    });
  return store.recordTurnAtomic(
    sessionId,
    "anthropic",
    fp,
    (prev, turnIndex) => ({
      sessionId,
      turnIndex,
      timestampMs: atMs,
      requestStartedMs: atMs,
      provider: "anthropic",
      endpoint: "/v1/messages",
      model,
      statusCode: 200,
      latencyMs: 100,
      healed: false,
      healChanges: [],
      usage,
      costUsd: null,
      diagnosis: diagnose(prev),
      rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: atMs, diagnose }
  );
}

function compactedSession(): { store: KvStore; turns: TurnRecord[] } {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "c", label: "compaction", healed: false });
  const t0 = 1_766_000_000_000;
  const turns = [
    record(store, "c", { ...KEYED, model, system, tools, messages: history.slice(0, 11) }, {
      inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 59_900, outputTokens: 200, totalPromptTokens: 60_000,
    }, t0),
    record(store, "c", { ...KEYED, model, system, tools, messages: history }, {
      inputTokens: 100, cacheReadTokens: 59_900, cacheWriteTokens: 1_000, outputTokens: 200, totalPromptTokens: 61_000,
    }, t0 + 20_000),
    record(store, "c", {
      ...KEYED,
      model,
      system,
      tools,
      messages: compactedMessages,
    }, { inputTokens: 100, cacheReadTokens: 8_000, cacheWriteTokens: 2_900, outputTokens: 200, totalPromptTokens: 11_000 }, t0 + 40_000),
  ];
  return { store, turns };
}

describe("COMPACTED through the store, gates and HUD", () => {
  it("links the compacted request to the turn before it and classifies it", () => {
    const { turns } = compactedSession();
    expect(turns[2].diagnosis.prevTurnIndex).toBe(turns[1].turnIndex);
    expect(turns[2].diagnosis.kind).toBe("COMPACTED");
    expect(turns[2].diagnosis.compaction).toMatchObject({ messagesBefore: 12, messagesAfter: 2, keptPrefixTokens: 8_000, uncachedTokens: 3_000, confidence: "confirmed" });
    expect(turns[2].diagnosis.compaction!.recacheUsd).toBeGreaterThan(0);
  });

  it("counts the turn in the weighted hit rate, as a compaction and not as a break", () => {
    const { store } = compactedSession();
    const s = store.getSessionSummary("c")!;
    expect(s.breakCount).toBe(0);
    expect(s.compactionCount).toBe(1);
    // Warm-up excluded; the compacted turn's 8,000 of 11,000 tokens count honestly.
    expect(s.weightedCacheHitRate).toBeCloseTo((59_900 + 8_000) / (61_000 + 11_000), 10);
    // The live aggregate agrees with the full aggregation.
    expect(store.getLiveSessionSummary("c")).toMatchObject({ breakCount: 0, compactionCount: 1 });
    expect(store.listSessions().find((x) => x.id === "c")).toMatchObject({ breakCount: 0, compactionCount: 1 });
  });

  it("--fail-on-break passes on a compaction; --fail-on-compaction fails", () => {
    const { store } = compactedSession();
    const s = store.getSessionSummary("c");
    expect(evaluateCiGates(s, { failOnBreak: true })).toMatchObject({ status: "passed" });
    const gate = evaluateCiGates(s, { failOnBreak: true, failOnCompaction: true });
    expect(gate.status).toBe("failed");
    expect(gate.reasons.join(" ")).toMatch(/compaction/);
  });

  it("parses --fail-on-compaction", () => {
    expect(parseArgs(["--fail-on-compaction", "--", "claude"]).failOnCompaction).toBe(true);
    expect(parseArgs(["--", "claude"]).failOnCompaction).toBeFalsy();
  });

  it("prints a neutral HUD line and keeps the compaction out of the worst break", () => {
    const { store } = compactedSession();
    const turns = store.getSessionTurnSummaries("c");
    const line = formatTurnLine(turns[2]);
    expect(line).toContain("COMPACTED");
    expect(line).toContain("12 → 2 messages");
    expect(line).not.toContain("⚠");
    const exit = formatExitSummary(turns, "ui");
    expect(exit).toContain("Compactions: 1");
    expect(exit).not.toContain("Worst break");
  });
});
