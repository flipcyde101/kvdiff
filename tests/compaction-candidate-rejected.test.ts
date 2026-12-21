import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import { buildSessionReport, formatNotBreakLines } from "../src/cli.js";
import { compactionRejectedNote, compactionRejectedShortText } from "../src/report/measure-labels.js";
import { compactionRejectedNote as uiCompactionRejectedNote } from "../ui/src/labels.js";
import type { CacheDiagnosis, TokenUsage, TurnRecord } from "../src/types.js";
import { CC_SUMMARY_OPENING, SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";

/**
 * A request can be checked as a compaction of an earlier turn and then not compared with it: an
 * earlier turn starts with its first message, the structure is not a compaction, or a structural
 * check failed. The turn records which turn was checked and why it was not used
 * (diagnosis.compactionCandidateRejected), so the report and the UI can say why it is not a
 * confirmed or possible compaction of that turn.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const system = [{ type: "text", text: "You are a coding agent. Keep replies short." }];
const msg = (role: "user" | "assistant", text: string) => ({ role, content: text });
const history = (n: number) => Array.from({ length: n }, (_, i) => msg(i % 2 === 0 ? "user" : "assistant", `message ${i}`));
const body = (messages: unknown[], identity = true) => ({
  model: "claude-sonnet-4-5",
  max_tokens: 100,
  ...(identity ? { metadata: claudeCodeMetadata(SESSION_A) } : {}),
  system,
  messages,
});
const usage = (read: number, write: number): TokenUsage => ({
  inputTokens: 10, cacheReadTokens: read, cacheWriteTokens: write, outputTokens: 5, totalPromptTokens: 10 + read + write,
  reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true },
});

function newStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}

let clock = 1_767_400_000_000;
function record(store: KvStore, b: unknown, u: TokenUsage, judge = true): TurnRecord {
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
      sessionId: "s", turnIndex, timestampMs: at + 500, requestStartedMs: at, provider: "anthropic", endpoint: "/v1/messages",
      model: "claude-sonnet-4-5", statusCode: 200, latencyMs: 500, healed: false, healChanges: [], usage: u,
      diagnosis: diagnose(prev), rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: at, ...(judge ? { diagnose } : {}) }
  );
}

/** Three turns of one conversation: 1, 5 and 9 messages. */
function conversation(store: KvStore, identity = true): void {
  record(store, body(history(1), identity), usage(0, 2_000));
  record(store, body(history(5), identity), usage(2_000, 400));
  record(store, body(history(9), identity), usage(2_400, 400));
}

describe("a rejected compaction candidate is recorded on the turn", () => {
  it("evidence incomplete: the request has no summary marker, so it is not compared with the turn it shortened", () => {
    const store = newStore();
    conversation(store);
    const t = record(store, body([msg("user", "Here is where we are: the parser is half done."), msg("user", "Go on.")]), usage(1_500, 300));
    expect(t.diagnosis.prevTurnIndex ?? null).toBeNull();
    expect(t.diagnosis.compactionCandidateRejected).toEqual({
      candidateTurnIndex: 3,
      link: "predecessor",
      reason: "evidence_incomplete",
      evidenceGaps: ["no_summary_marker"],
    });
  });

  it("opener sent before: an earlier turn starts with the request's first message", () => {
    const store = newStore();
    conversation(store);
    const t = record(store, body([msg("user", "message 0"), msg("assistant", "another answer"), msg("user", "and a new question")]), usage(2_000, 100));
    expect(t.diagnosis.compactionCandidateRejected).toEqual({ candidateTurnIndex: 3, link: "predecessor", reason: "opener_sent_before" });
  });

  it("no conversation identity and a failed check: the possible predecessor is named with the reason", () => {
    const store = newStore();
    conversation(store, false);
    const t = record(store, body([msg("user", "Here is where we are."), msg("user", "Go on.")], false), usage(1_500, 300));
    expect(t.diagnosis.compaction).toBeUndefined();
    expect(t.diagnosis.compactionCandidateRejected).toMatchObject({ candidateTurnIndex: 3, link: "unproven", reason: "evidence_incomplete" });
    expect(t.diagnosis.compactionCandidateRejected?.evidenceGaps).toContain("no_summary_marker");
  });

  it("not judged: recorded without a diagnosis that can judge the candidate", () => {
    const store = newStore();
    conversation(store);
    const t = record(store, body([msg("user", `${CC_SUMMARY_OPENING}\nShort replies.`), msg("user", "Go on.")]), usage(1_500, 300), false);
    expect(t.diagnosis.compactionCandidateRejected).toEqual({ candidateTurnIndex: 3, link: "predecessor", reason: "not_judged" });
  });

  it("an accepted candidate leaves no such note, and neither does an ordinary turn", () => {
    const store = newStore();
    conversation(store);
    const t = record(store, body([msg("user", `${CC_SUMMARY_OPENING}\nShort replies.`), msg("user", "Go on.")]), usage(1_500, 300));
    expect(t.diagnosis.prevTurnIndex).toBe(3);
    expect(t.diagnosis.compaction).toBeDefined();
    expect(t.diagnosis.compactionCandidateRejected).toBeUndefined();
    for (const earlier of store.getSessionTurnSummaries("s").slice(0, 3)) expect(earlier.diagnosis.compactionCandidateRejected).toBeUndefined();
  });

  it("is kept in the store and said in the text report and by the UI's note", () => {
    const store = newStore();
    conversation(store);
    record(store, body([msg("user", "Here is where we are: the parser is half done."), msg("user", "Go on.")]), usage(1_500, 300));
    const report = buildSessionReport(store, "s")!;
    const stored = report.turns[3].diagnosis.compactionCandidateRejected;
    expect(stored).toMatchObject({ candidateTurnIndex: 3, reason: "evidence_incomplete" });
    expect(formatNotBreakLines(report)).toContain(
      "  1 compaction candidate not used (turn 4: checked as a compaction of turn 3, not used: no compaction summary marker)"
    );
    expect(compactionRejectedNote(report.turns[3].diagnosis)).toEqual({
      title: "Compaction candidate not used",
      detail:
        "kvdiff checked whether this request compacts turn #3 and did not compare it with that turn: the request is shaped like a " +
        "compaction of it, but the evidence is missing (no compaction summary marker).",
    });
  });

  it("the note's wording for each reason", () => {
    const note = (reason: "opener_sent_before" | "not_compaction" | "not_judged") =>
      compactionRejectedNote({ compactionCandidateRejected: { candidateTurnIndex: 7, link: "predecessor", reason } })?.detail;
    expect(note("opener_sent_before")).toMatch(/an earlier turn starts with this request's first message, so it continues that conversation/);
    expect(note("not_compaction")).toMatch(/compared with turn #7, the request is not structured like a compaction/);
    // Neon S17: cause-neutral, since a missing body or unmeasured usage leaves it unjudged too.
    expect(note("not_judged")).toMatch(
      /it could not be judged: that turn's request body, this turn's measured usage or a diagnosis to judge it with was not available\./
    );
    expect(note("not_judged")).not.toMatch(/recorded without a diagnosis/);
    expect(compactionRejectedNote({})).toBeNull();
    // Astra 8A05: only a judged answer says "not a compaction"; an unjudged or incomplete one is neutral.
    const title = (reason: "opener_sent_before" | "not_compaction" | "not_judged" | "evidence_incomplete") =>
      compactionRejectedNote({ compactionCandidateRejected: { candidateTurnIndex: 7, link: "predecessor", reason } })?.title;
    expect(title("opener_sent_before")).toBe("Not a compaction of turn #7");
    expect(title("not_compaction")).toBe("Not a compaction of turn #7");
    expect(title("not_judged")).toBe("Compaction candidate not used");
    expect(title("evidence_incomplete")).toBe("Compaction candidate not used");
    const short = (reason: "not_compaction" | "not_judged") =>
      compactionRejectedShortText({ candidateTurnIndex: 7, link: "predecessor", reason });
    expect(short("not_compaction")).toBe("not a compaction of turn 7: not structured like a compaction");
    expect(short("not_judged")).toBe("checked as a compaction of turn 7, not used: not judged");
    // The UI's inspector shows the same note.
    expect(uiCompactionRejectedNote).toBe(compactionRejectedNote);
  });
});
