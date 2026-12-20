import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { ProviderKind, TurnRecord } from "../src/types.js";

/**
 * H4, R09, R10 (third review): the ancestry proof applies in every path that decides a break or a
 * loss. A comparison that is not proven is marked inferred; an explicit parent always wins; a valid
 * ancestor is found behind many newer helper branches.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const model = "claude-sonnet-4-5";
const system = "You are Claude Code.";
const u = (t: string) => ({ role: "user", content: t });
const a = (t: string) => ({ role: "assistant", content: t });

let clock = 1_766_000_000_000;
function recordBody(
  store: KvStore,
  provider: ProviderKind,
  body: Record<string, unknown>,
  opts: { startedAt?: number; responseId?: string; endpoint?: string } = {}
): TurnRecord {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const fp = extractConversationFingerprint(provider, raw);
  clock += 10_000;
  const startedAt = opts.startedAt ?? clock;
  const usage = { inputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 100, outputTokens: 50, totalPromptTokens: 2_200 };
  const m = typeof body.model === "string" ? body.model : model;
  return store.recordTurnAtomic(
    "s",
    provider,
    fp,
    (prev, turnIndex) => ({
      sessionId: "s",
      turnIndex,
      timestampMs: startedAt + 100,
      requestStartedMs: startedAt,
      responseId: opts.responseId ?? null,
      provider,
      endpoint: opts.endpoint ?? "/v1/messages",
      model: m,
      statusCode: 200,
      latencyMs: 100,
      healed: false,
      healChanges: [],
      usage,
      diagnosis: diagnoseCacheBreak({
        provider,
        prevTurn: prev,
        currBody: raw,
        currModel: m,
        currTimestampMs: startedAt + 100,
        currRequestStartMs: startedAt,
        currUsage: usage,
      }),
      rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: startedAt }
  );
}
const record = (store: KvStore, messages: unknown[]) => recordBody(store, "anthropic", { model, system, messages });

function newStore(): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "s", healed: false });
  return store;
}

describe("H4: a sole divergent candidate is an uncertain comparison", () => {
  it("two independently started helper branches: compared, counted, but marked inferred", () => {
    const store = newStore();
    const t1 = record(store, [u("fix the bug"), a("looking"), u("helper branch B")]);
    const t2 = record(store, [u("fix the bug"), a("looking"), u("helper branch C"), a("x"), u("y")]);
    expect(t2.diagnosis.prevTurnIndex).toBe(t1.turnIndex);
    expect(t2.diagnosis.kind).toBe("HISTORY_MUTATED");
    expect(t2.diagnosis.baselineInferred).toBe(true);
    expect(t2.diagnosis.summary).toMatch(/uncertain comparison/i);
    // Still a break with a loss: the miss is measured, only its cause is inferred.
    expect(store.getSessionSummary("s")!.breakCount).toBe(1);
  });

  it("a proven ancestor is not marked", () => {
    const store = newStore();
    record(store, [u("fix the bug")]);
    const t2 = record(store, [u("fix the bug"), a("looking"), u("go")]);
    expect(t2.diagnosis.baselineInferred).toBeUndefined();
  });

  it("an edit chosen over a proven ancestor is marked inferred", () => {
    const store = newStore();
    record(store, [u("fix the bug")]);
    record(store, [u("fix the bug"), a("looking"), u("continue")]);
    const t3 = record(store, [u("fix the bug"), a("looking"), u("continue"), a("done"), u("now tests")]);
    const t4 = record(store, [u("fix the bug"), a("looking"), u("continue EDITED"), a("done"), u("now tests"), a("ok"), u("more")]);
    expect(t4.diagnosis.prevTurnIndex).toBe(t3.turnIndex);
    expect(t4.diagnosis.kind).toBe("HISTORY_MUTATED");
    expect(t4.diagnosis.baselineInferred).toBe(true);
  });

  it("a first message rewritten: a system-prompt match is no comparison at all (H4, round 6)", () => {
    const store = newStore();
    record(store, [u("<reminder>today is Monday</reminder> fix the bug"), a("looking"), u("go")]);
    const t2 = record(store, [u("<reminder>today is Tuesday</reminder> fix the bug"), a("looking"), u("go"), a("x"), u("y")]);
    expect(t2.diagnosis.prevTurnIndex).toBeNull();
    expect(t2.diagnosis.wastedTokens).toBe(0);
    expect(t2.diagnosis.baselineUnreliable).toBe(true);
    expect(t2.diagnosis.summary).toMatch(/No reliable comparison/);
  });
});

describe("R09: an explicit Responses parent wins over millisecond ordering", () => {
  it("a continuation that started in the same millisecond as its parent is compared with it", () => {
    const store = newStore();
    const body = { model: "gpt-5.4", instructions: "You are Codex.", input: [{ role: "user", content: "hi" }] };
    const parent = recordBody(store, "openai", body, { startedAt: 50_000, responseId: "resp_parent", endpoint: "/v1/responses" });
    const child = recordBody(
      store,
      "openai",
      { model: "gpt-5.4", instructions: "You are Codex.", previous_response_id: "resp_parent", input: [{ role: "user", content: "more" }] },
      { startedAt: 50_000, endpoint: "/v1/responses" }
    );
    expect(child.diagnosis.prevTurnIndex).toBe(parent.turnIndex);
  });
});

describe("R10: a valid ancestor behind more than 64 newer helper branches", () => {
  it("pages through the candidates instead of giving up after the newest 64", () => {
    const store = newStore();
    const root = record(store, [u("fix the bug"), a("main 1"), u("main 2")]);
    for (let i = 0; i < 70; i++) record(store, [u("fix the bug"), a(`helper ${i}`), u(`helper ${i} q`)]);
    const ext = record(store, [u("fix the bug"), a("main 1"), u("main 2"), a("main 3"), u("main 4")]);
    expect(ext.diagnosis.prevTurnIndex).toBe(root.turnIndex);
    expect(ext.diagnosis.kind).not.toBe("FIRST_TURN");
    expect(ext.diagnosis.baselineInferred).toBeUndefined();
  });
});

describe("Fractional same-millisecond request starts (proxy arrival order)", () => {
  it("are stored exactly and order baselines within one millisecond", () => {
    const store = newStore();
    const t1 = recordBody(store, "anthropic", { model, system, messages: [u("same ms")] }, { startedAt: 70_000.001 });
    const t2 = recordBody(store, "anthropic", { model, system, messages: [u("same ms"), a("ok"), u("next")] }, { startedAt: 70_000.002 });
    const t3 = recordBody(
      store,
      "anthropic",
      { model, system, messages: [u("same ms"), a("ok"), u("next"), a("ok"), u("third")] },
      { startedAt: 70_000.003 }
    );
    expect(t3.diagnosis.prevTurnIndex).toBe(t2.turnIndex);
    // A request that arrived between the two only sees the one that started before it.
    const between = recordBody(
      store,
      "anthropic",
      { model, system, messages: [u("same ms"), a("ok"), u("next"), a("ok"), u("other")] },
      { startedAt: 70_000.0015 }
    );
    expect(between.diagnosis.prevTurnIndex).toBe(t1.turnIndex);
    expect(store.getSessionTurns("s").map((t) => t.requestStartedMs)).toEqual([70_000.001, 70_000.002, 70_000.003, 70_000.0015]);
  });
});
