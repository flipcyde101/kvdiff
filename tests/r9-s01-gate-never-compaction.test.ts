import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import { evaluateCiGates, evaluateSessionGates } from "../src/cli.js";
import type { CacheDiagnosis, CompactionCandidateRejection, CompactionEvidenceGap, SessionSummary, TokenUsage, TurnRecord } from "../src/types.js";
import { CC_SUMMARY_OPENING, SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";
import { turn } from "./helpers/field-fixtures.js";

/*
 * Neon round 3 S01 (a regression of the R05 gate change): every compaction candidate rejected as
 * `evidence_incomplete` made --fail-on-compaction exit 3, including candidates whose own evidence
 * gaps show they were never a compaction: the request does not open with the agent's summary
 * (`no_summary_marker`), or its tools or system prompt changed (`context_changed`). An ordinary run
 * that starts a second conversation or a subagent under the same system prompt has such a
 * candidate, so a clean run could never pass.
 *
 * Such a candidate is now a judged answer, like `not_compaction`. A candidate that opened with the
 * summary under the same context but failed another check, or whose gaps were not recorded, or
 * that nothing could judge, still gives insufficient data (exit 3).
 */

const summary = (over: Partial<SessionSummary> = {}): SessionSummary =>
  ({ turnCount: 3, breakCount: 0, compactionCount: 0, weightedCacheHitRate: 0.9, ...over }) as unknown as SessionSummary;
const gates = { failOnBreak: false, failOnCompaction: true };
const plain = (i: number) => turn(i, { kind: "NONE", byteOffset: null, jsonPath: null, wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.97 });
const rejected = (i: number, reason: CompactionCandidateRejection["reason"], evidenceGaps?: CompactionEvidenceGap[]) =>
  turn(i, {
    kind: "FIRST_TURN",
    byteOffset: null,
    jsonPath: null,
    wastedUsd: null,
    wastedTokens: 0,
    cacheHitRate: 0.1,
    compactionCandidateRejected: { candidateTurnIndex: i - 1, link: "predecessor", reason, ...(evidenceGaps ? { evidenceGaps } : {}) },
  });

describe("S01: a candidate whose gaps show it was never a compaction lets the gate pass", () => {
  it.each<[string, CompactionEvidenceGap[]]>([
    ["no summary marker", ["no_summary_marker"]],
    ["changed context", ["context_changed"]],
    ["no summary marker and a changed context", ["no_summary_marker", "context_changed"]],
    ["no summary marker beside a failed size check", ["few_replaced", "no_summary_marker"]],
    ["a changed context beside a failed size check", ["context_changed", "too_many_new_items"]],
  ])("%s: passed", (_label, gaps) => {
    expect(evaluateCiGates(summary(), gates, undefined, [plain(1), plain(2), rejected(3, "evidence_incomplete", gaps)])).toEqual({
      status: "passed",
      passed: true,
      reasons: [],
    });
  });

  it.each<[string, CompactionCandidateRejection["reason"], CompactionEvidenceGap[] | undefined]>([
    ["summary marker, same context, a failed size check", "evidence_incomplete", ["small_history"]],
    ["summary marker, same context, too many new items", "evidence_incomplete", ["too_many_new_items", "few_replaced"]],
    ["gaps not recorded", "evidence_incomplete", undefined],
    ["nothing could judge it (body or usage missing)", "not_judged", undefined],
  ])("control, %s: still insufficient data", (_label, reason, gaps) => {
    const result = evaluateCiGates(summary(), gates, undefined, [plain(1), plain(2), rejected(3, reason, gaps)]);
    expect(result.status).toBe("insufficient_data");
    expect(result.reasons.join("\n")).toMatch(/--fail-on-compaction cannot be checked: turn 3 /);
  });

  it("a never-compaction candidate beside a partial one names only the partial one", () => {
    const result = evaluateCiGates(summary({ turnCount: 4 }), gates, undefined, [
      plain(1),
      rejected(2, "evidence_incomplete", ["no_summary_marker"]),
      plain(3),
      rejected(4, "evidence_incomplete", ["small_history"]),
    ]);
    expect(result.status).toBe("insufficient_data");
    expect(result.reasons).toEqual([
      "--fail-on-compaction cannot be checked: turn 4 is shaped like a context compaction, but the evidence is partial (possible compaction)",
    ]);
  });
});

// ---- The reviewer's scenario, recorded through the store ---------------------------------------

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const system = [{ type: "text", text: "You are a coding agent. Keep replies short." }];
const msg = (role: "user" | "assistant", text: string) => ({ role, content: text });
const history = (n: number) => Array.from({ length: n }, (_, i) => msg(i % 2 === 0 ? "user" : "assistant", `message ${i}`));
const body = (messages: unknown[]) => ({ model: "claude-sonnet-4-5", max_tokens: 100, metadata: claudeCodeMetadata(SESSION_A), system, messages });
const usage = (read: number, write: number): TokenUsage => ({
  inputTokens: 10,
  cacheReadTokens: read,
  cacheWriteTokens: write,
  outputTokens: 5,
  totalPromptTokens: 10 + read + write,
  reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true },
});

let clock = 1_767_500_000_000;
function record(store: KvStore, b: unknown, u: TokenUsage): TurnRecord {
  const raw = Buffer.from(JSON.stringify(b), "utf8");
  clock += 20_000;
  const at = clock;
  const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
    diagnoseCacheBreak({ provider: "anthropic", prevTurn: prev, currBody: raw, currModel: "claude-sonnet-4-5", currTimestampMs: at + 500, currRequestStartMs: at, currUsage: u });
  return store.recordTurnAtomic(
    "s",
    "anthropic",
    extractConversationFingerprint("anthropic", raw),
    (prev, turnIndex): NewTurn => ({
      sessionId: "s",
      turnIndex,
      timestampMs: at + 500,
      requestStartedMs: at,
      provider: "anthropic",
      endpoint: "/v1/messages",
      model: "claude-sonnet-4-5",
      statusCode: 200,
      latencyMs: 500,
      healed: false,
      healChanges: [],
      usage: u,
      diagnosis: diagnose(prev),
      rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: at, diagnose }
  );
}

function runWithSecondConversation(secondOpening: unknown[]): { store: KvStore; last: TurnRecord } {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  record(store, body(history(1)), usage(0, 2_000));
  record(store, body(history(5)), usage(2_000, 400));
  record(store, body(history(9)), usage(2_400, 400));
  const last = record(store, body(secondOpening), usage(1_500, 300));
  return { store, last };
}

describe("S01: an ordinary run that starts a second conversation passes --fail-on-compaction", () => {
  it("a new two-message prompt under the same system prompt", () => {
    const { store, last } = runWithSecondConversation([msg("user", "Check linting."), msg("user", "Then run the tests.")]);
    expect(last.diagnosis.compactionCandidateRejected).toMatchObject({ reason: "evidence_incomplete", evidenceGaps: ["no_summary_marker"] });
    expect(evaluateSessionGates(store, "s", gates)).toEqual({ status: "passed", passed: true, reasons: [] });
  });

  it("control: the agent's own compaction still fails the gate (exit 2)", () => {
    const { store } = runWithSecondConversation([msg("user", `${CC_SUMMARY_OPENING}\nShort replies.`), msg("user", "Go on.")]);
    expect(evaluateSessionGates(store, "s", gates).status).toBe("failed");
  });
});
