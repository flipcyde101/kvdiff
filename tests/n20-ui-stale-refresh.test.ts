import { describe, expect, it } from "vitest";
import { UnauthorizedError, type SessionSummary, type TurnSummary } from "../ui/src/api.js";
import { createSessionsRefresher, type RefreshTarget } from "../ui/src/sessionsRefresh.js";
import type { SessionTurnsView } from "../ui/src/sessionTurns.js";

/**
 * N20: a refresh that a newer one replaced must not touch the screen any more. The reviewer's race:
 * refresh 1 has its session list and waits for the turns; refresh 2 starts and gets HTTP 401 (kvdiff
 * restarted, new token), so the sign-in banner shows; then refresh 1's turns arrive and it cleared
 * the banner and stamped the stale data as fresh.
 */

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const session = (id: string, turnCount = 1) => ({ id, turnCount }) as unknown as SessionSummary;
const turn = (id: number, sessionId: string) => ({ id, sessionId, diagnosis: { kind: "CACHE_HIT" } }) as unknown as TurnSummary;
const ready = (sessionId: string, turns: TurnSummary[]): SessionTurnsView => ({ sessionId, turns, status: "ready", error: null });

function screen() {
  const sessionsCalls: Array<ReturnType<typeof deferred<SessionSummary[]>>> = [];
  const turnsCalls: Array<{ sessionId: string | null; answer: ReturnType<typeof deferred<SessionTurnsView | null>> }> = [];
  const state = {
    active: null as string | null,
    sessions: [] as SessionSummary[],
    authNeeded: false,
    error: null as string | null,
    refreshing: false,
    loaded: false,
    updates: 0,
    selected: [] as Array<{ ids: number[]; keepCurrent: boolean }>,
    reconciled: [] as string[],
  };
  const target: RefreshTarget = {
    fetchSessions: () => {
      const d = deferred<SessionSummary[]>();
      sessionsCalls.push(d);
      return d.promise;
    },
    cancelTurns: () => {},
    loadTurns: (sessionId) => {
      const answer = deferred<SessionTurnsView | null>();
      turnsCalls.push({ sessionId, answer });
      return answer.promise;
    },
    getActiveSessionId: () => state.active,
    setActiveSessionId: (id) => void (state.active = id),
    setSessions: (list) => void (state.sessions = list),
    selectTurn: (turns, keepCurrent) => void state.selected.push({ ids: turns.map((t) => t.id), keepCurrent }),
    resetFilters: () => {},
    setErrorMsg: (message) => void (state.error = message),
    setAuthNeeded: (needed) => void (state.authNeeded = needed),
    setRefreshing: (on) => void (state.refreshing = on),
    setLoaded: () => void (state.loaded = true),
    setUpdated: () => void state.updates++,
    reconcile: {
      ambiguous: () => void state.reconciled.push("ambiguous"),
      settled: () => void state.reconciled.push("settled"),
      cancel: () => void state.reconciled.push("cancel"),
    },
  };
  return { state, sessionsCalls, turnsCalls, refresher: createSessionsRefresher(target) };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("N20: only the newest refresh may change the screen", () => {
  it("a replaced refresh whose turns arrive late does not clear the sign-in notice (the reviewer's race)", async () => {
    const { state, sessionsCalls, turnsCalls, refresher } = screen();
    const first = refresher.refresh(false);
    sessionsCalls[0].resolve([session("S1")]);
    await settle();
    expect(turnsCalls.map((c) => c.sessionId)).toEqual(["S1"]);

    const second = refresher.refresh(true);
    sessionsCalls[1].reject(new UnauthorizedError());
    await second;
    expect(state.authNeeded).toBe(true);
    expect(refresher.busy()).toBe(false);

    // Refresh 1's turns request was sent before the restart and still answers.
    turnsCalls[0].answer.resolve(ready("S1", [turn(1, "S1")]));
    await first;
    expect(state.authNeeded).toBe(true);
    expect(state.updates).toBe(0);
    expect(state.selected).toEqual([]);
  });

  it("a replaced refresh does not report a late turns failure either", async () => {
    const { state, sessionsCalls, turnsCalls, refresher } = screen();
    const first = refresher.refresh(false);
    sessionsCalls[0].resolve([session("S1")]);
    await settle();
    const second = refresher.refresh(true);
    sessionsCalls[1].resolve([session("S1")]);
    await settle();
    turnsCalls[1].answer.resolve(ready("S1", [turn(1, "S1")]));
    await second;
    expect(state.updates).toBe(1);
    expect(state.error).toBeNull();

    turnsCalls[0].answer.resolve({ sessionId: "S1", turns: [], status: "error", error: "HTTP 500" });
    await first;
    expect(state.error).toBeNull();
    expect(state.authNeeded).toBe(false);
  });

  it("an aborted refresh (unmount) changes nothing when its turns arrive", async () => {
    const { state, sessionsCalls, turnsCalls, refresher } = screen();
    const first = refresher.refresh(false);
    sessionsCalls[0].resolve([session("S1")]);
    await settle();
    refresher.abort();
    turnsCalls[0].answer.resolve(ready("S1", [turn(1, "S1")]));
    await first;
    expect(state.updates).toBe(0);
    expect(state.selected).toEqual([]);
  });
});

describe("the refresh keeps doing what it did", () => {
  it("loads the list, keeps the active session, picks a turn and marks the data fresh", async () => {
    const { state, sessionsCalls, turnsCalls, refresher } = screen();
    state.active = "S2";
    const run = refresher.refresh(true);
    expect(state.refreshing).toBe(true);
    expect(refresher.busy()).toBe(true);
    sessionsCalls[0].resolve([session("S1"), session("S2")]);
    await settle();
    expect(state.active).toBe("S2");
    expect(turnsCalls[0].sessionId).toBe("S2");
    turnsCalls[0].answer.resolve(ready("S2", [turn(7, "S2"), turn(8, "S2")]));
    await run;
    expect(state.sessions.map((s) => s.id)).toEqual(["S1", "S2"]);
    expect(state.selected).toEqual([{ ids: [7, 8], keepCurrent: true }]);
    expect(state.updates).toBe(1);
    expect(state.authNeeded).toBe(false);
    expect(state.loaded).toBe(true);
    expect(state.refreshing).toBe(false);
    expect(state.reconciled).toEqual(["settled"]);
    expect(refresher.busy()).toBe(false);
  });

  it("falls back to the first session when the active one is gone", async () => {
    const { state, sessionsCalls, turnsCalls, refresher } = screen();
    state.active = "gone";
    const run = refresher.refresh(true);
    sessionsCalls[0].resolve([session("S1"), session("S2")]);
    await settle();
    expect(state.active).toBe("S1");
    turnsCalls[0].answer.resolve(ready("S1", []));
    await run;
  });

  it("an HTTP 401 on the list asks for sign-in; any other failure keeps the data and says so", async () => {
    const a = screen();
    const run = a.refresher.refresh(true);
    a.sessionsCalls[0].reject(new UnauthorizedError());
    await run;
    expect(a.state.authNeeded).toBe(true);
    expect(a.state.loaded).toBe(true);

    const b = screen();
    const run2 = b.refresher.refresh(true);
    b.sessionsCalls[0].reject(new Error("HTTP 500"));
    await run2;
    expect(b.state.authNeeded).toBe(false);
    expect(b.state.error).toContain("HTTP 500");
  });

  it("a live session seen during the request is merged and asks for a follow-up", async () => {
    const { state, sessionsCalls, turnsCalls, refresher } = screen();
    const run = refresher.refresh(true);
    refresher.noteLive(session("S9", 3));
    sessionsCalls[0].resolve([session("S1")]);
    await settle();
    expect(state.sessions.map((s) => s.id)).toEqual(["S9", "S1"]);
    turnsCalls[0].answer.resolve(ready("S9", []));
    await run;
    expect(state.reconciled).toEqual(["ambiguous"]);
    // Outside a request a live summary is not kept.
    refresher.noteLive(session("S10"));
    const again = refresher.refresh(true);
    sessionsCalls[1].resolve([session("S1")]);
    await settle();
    expect(state.sessions.map((s) => s.id)).toEqual(["S1"]);
    turnsCalls[1].answer.resolve(ready("S1", []));
    await again;
  });
});

/*
 * Neon R19: a refresh whose session list overlapped a live event ambiguously scheduled one more
 * refresh even when its turns came back HTTP 401 (kvdiff restarted with a new token), sending it
 * into the server that had just refused, and a 401 left a reconciliation scheduled earlier in
 * place. A 401 now cancels any scheduled reconciliation and schedules none.
 */
describe("R19: HTTP 401 stops the reconciliation", () => {
  it("an ambiguous snapshot whose turns are refused schedules no follow-up", async () => {
    const { state, sessionsCalls, turnsCalls, refresher } = screen();
    const run = refresher.refresh(true);
    refresher.noteLive(session("S9", 3));
    sessionsCalls[0].resolve([session("S1")]);
    await settle();
    turnsCalls[0].answer.resolve({ sessionId: "S9", turns: [], status: "unauthorized", error: null });
    await run;
    expect(state.authNeeded).toBe(true);
    expect(state.reconciled).toEqual(["cancel"]);
  });

  it("a refused session list cancels a scheduled reconciliation", async () => {
    const { state, sessionsCalls, refresher } = screen();
    const run = refresher.refresh(true);
    sessionsCalls[0].reject(new UnauthorizedError());
    await run;
    expect(state.reconciled).toEqual(["cancel"]);
  });
});
