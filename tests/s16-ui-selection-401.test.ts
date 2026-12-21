import { describe, expect, it } from "vitest";
import type { SessionSummary, TurnSummary } from "../ui/src/api.js";
import { applySelectedSessionView, createSessionsRefresher, type RefreshTarget } from "../ui/src/sessionsRefresh.js";
import type { SessionTurnsView } from "../ui/src/sessionTurns.js";

/**
 * Neon S16 (residual of R19): a refresh whose turns load a session selection replaced schedules no
 * reconciliation, and a selection answered with HTTP 401 cancels one already scheduled.
 */

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}
const session = (id: string, turnCount = 1) => ({ id, turnCount }) as unknown as SessionSummary;
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("a refresh whose turns load was replaced", () => {
  it("schedules no follow-up, even when its snapshot was ambiguous", async () => {
    const sessions = deferred<SessionSummary[]>();
    const turns = deferred<SessionTurnsView | null>();
    const reconciled: string[] = [];
    let active: string | null = null;
    const target: RefreshTarget = {
      fetchSessions: () => sessions.promise,
      cancelTurns: () => {},
      loadTurns: () => turns.promise,
      getActiveSessionId: () => active,
      setActiveSessionId: (id) => void (active = id),
      setSessions: () => {},
      selectTurn: () => {},
      resetFilters: () => {},
      setErrorMsg: () => {},
      setAuthNeeded: () => {},
      setRefreshing: () => {},
      setLoaded: () => {},
      setUpdated: () => {},
      reconcile: {
        ambiguous: () => void reconciled.push("ambiguous"),
        settled: () => void reconciled.push("settled"),
        cancel: () => void reconciled.push("cancel"),
      },
    };
    const refresher = createSessionsRefresher(target);
    const run = refresher.refresh(true);
    refresher.noteLive(session("S9", 3));
    sessions.resolve([session("S1")]);
    await settle();
    // A session chosen by hand replaced the load: the loader answers null.
    turns.resolve(null);
    await run;
    expect(reconciled).toEqual([]);
  });
});

describe("applySelectedSessionView", () => {
  const screen = () => {
    const state = { auth: null as boolean | null, error: undefined as string | null | undefined, picked: null as TurnSummary[] | null, calls: [] as string[] };
    return {
      state,
      target: {
        setAuthNeeded: (b: boolean) => void (state.auth = b),
        setErrorMsg: (m: string | null) => void (state.error = m),
        selectWorst: (t: TurnSummary[]) => void (state.picked = t),
        reconcile: { cancel: () => void state.calls.push("cancel") },
        abortRefresh: () => void state.calls.push("abort"),
      },
    };
  };

  it("HTTP 401 cancels a scheduled reconciliation and asks for the link", () => {
    const { state, target } = screen();
    applySelectedSessionView({ sessionId: "S2", turns: [], status: "unauthorized", error: null }, target);
    expect(state.calls).toEqual(["cancel", "abort"]);
    expect(state.auth).toBe(true);
    expect(state.picked).toBeNull();
  });

  it("a loaded session clears the sign-in notice and the error", () => {
    const { state, target } = screen();
    const turns = [{ id: 1 }] as unknown as TurnSummary[];
    applySelectedSessionView({ sessionId: "S2", turns, status: "ready", error: null }, target);
    expect(state.auth).toBe(false);
    expect(state.error).toBeNull();
    expect(state.picked).toBe(turns);
    expect(state.calls).toEqual([]);
  });

  it("an error says so, and a replaced load changes nothing", () => {
    const { state, target } = screen();
    applySelectedSessionView({ sessionId: "S2", turns: [], status: "error", error: "HTTP 500" }, target);
    expect(state.error).toBe("Couldn't load that session (HTTP 500).");
    const other = screen();
    applySelectedSessionView(null, other.target);
    expect(other.state).toEqual({ auth: null, error: undefined, picked: null, calls: [] });
  });
});
