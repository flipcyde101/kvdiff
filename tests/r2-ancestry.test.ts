import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { TurnRecord } from "../src/types.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const model = "claude-sonnet-4-5";
const system = "You are Claude Code.";
const u = (t: string) => ({ role: "user", content: t });
const a = (t: string) => ({ role: "assistant", content: t });

let clock = 1_766_000_000_000;
function record(store: KvStore, messages: unknown[], opts: { startedAt?: number } = {}): TurnRecord {
  const body = { model, system, messages };
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const fp = extractConversationFingerprint("anthropic", raw);
  clock += 10_000;
  const startedAt = opts.startedAt ?? clock;
  const usage = { inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 100, outputTokens: 50, totalPromptTokens: 2_200 };
  return store.recordTurnAtomic(
    "s",
    "anthropic",
    fp,
    (prev, turnIndex) => ({
      sessionId: "s",
      turnIndex,
      timestampMs: startedAt + 100,
      requestStartedMs: startedAt,
      provider: "anthropic",
      endpoint: "/v1/messages",
      model,
      statusCode: 200,
      latencyMs: 100,
      healed: false,
      healChanges: [],
      usage,
      costUsd: null,
      diagnosis: diagnoseCacheBreak({
        provider: "anthropic",
        prevTurn: prev,
        currBody: raw,
        currModel: model,
        currTimestampMs: startedAt + 100,
        currRequestStartMs: startedAt,
        currUsage: usage,
      }),
      rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: startedAt }
  );
}

function newStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}

describe("H4: with several turns sharing the opener, only a proven ancestor is a baseline", () => {
  it("a helper branch that started from the same opener is not compared with the main conversation", () => {
    const store = newStore();
    const main1 = record(store, [u("fix the bug")]);
    record(store, [u("fix the bug"), a("helper step"), u("helper follow-up")]); // newest, same opener, other branch
    const main2 = record(store, [u("fix the bug"), a("looking"), u("continue")]);
    expect(main2.diagnosis.prevTurnIndex).toBe(main1.turnIndex);
    expect(main2.diagnosis.kind).not.toBe("HISTORY_MUTATED");
  });

  it("an edited message after a shared stretch still compares with the turn it rewrote", () => {
    const store = newStore();
    record(store, [u("fix the bug")]);
    record(store, [u("fix the bug"), a("looking"), u("continue")]);
    const t3 = record(store, [u("fix the bug"), a("looking"), u("continue"), a("done"), u("now tests")]);
    const t4 = record(store, [u("fix the bug"), a("looking"), u("continue EDITED"), a("done"), u("now tests"), a("ok"), u("more")]);
    expect(t4.diagnosis.prevTurnIndex).toBe(t3.turnIndex);
    expect(t4.diagnosis.kind).toBe("HISTORY_MUTATED");
  });

  it("a single earlier turn with the opener stays the baseline even when edited", () => {
    const store = newStore();
    const t1 = record(store, [u("fix the bug"), a("looking"), u("continue")]);
    const t2 = record(store, [u("fix the bug"), a("looking EDITED"), u("continue"), a("x"), u("y")]);
    expect(t2.diagnosis.prevTurnIndex).toBe(t1.turnIndex);
    expect(t2.diagnosis.kind).toBe("HISTORY_MUTATED");
  });

  it("no proven ancestor among several candidates: no reliable comparison, not the most recent guess", () => {
    const store = newStore();
    record(store, [u("fix the bug"), a("branch A"), u("a follow-up")]);
    record(store, [u("fix the bug"), a("branch B"), u("b follow-up")]);
    const t3 = record(store, [u("fix the bug"), a("branch C"), u("c follow-up"), a("x"), u("y")]);
    expect(t3.diagnosis.kind).toBe("FIRST_TURN");
    expect(t3.diagnosis.baselineUnreliable).toBe(true);
    expect(t3.diagnosis.prevTurnIndex ?? null).toBeNull();
    expect(t3.diagnosis.summary).toMatch(/no reliable comparison/i);
  });

  it("moved cache_control breakpoints do not break ancestry", () => {
    const s2 = newStore();
    const p1 = record(s2, [{ role: "user", content: [{ type: "text", text: "go", cache_control: { type: "ephemeral" } }] }]);
    record(s2, [{ role: "user", content: [{ type: "text", text: "go" }] }, a("other branch"), u("zzz")]);
    const p3 = record(s2, [{ role: "user", content: [{ type: "text", text: "go" }] }, a("main"), { role: "user", content: [{ type: "text", text: "next", cache_control: { type: "ephemeral" } }] }]);
    expect(p3.diagnosis.prevTurnIndex).toBe(p1.turnIndex);
  });
});

describe("M6: a request started in the same millisecond is never its own parent", () => {
  it("excludes candidates that started at the same time", () => {
    const store = newStore();
    const t1 = record(store, [u("fix the bug")], { startedAt: 5_000 });
    const t2 = record(store, [u("fix the bug"), a("x"), u("y")], { startedAt: 9_000 });
    const t3 = record(store, [u("fix the bug"), a("x"), u("y"), a("z"), u("w")], { startedAt: 9_000 });
    expect(t2.diagnosis.prevTurnIndex).toBe(t1.turnIndex);
    expect(t3.diagnosis.prevTurnIndex).toBe(t1.turnIndex);
  });
});

describe("N13: baseline lookups order by request start through an index", () => {
  it("uses the expression index instead of sorting the session's turns", () => {
    const store = newStore();
    const plan = store.explainBaselineQuery();
    expect(plan).toMatch(/idx_turns_session_first_user_started/);
    expect(plan).not.toMatch(/TEMP B-TREE/);
  });
});
