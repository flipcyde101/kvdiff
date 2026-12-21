import { describe, expect, it } from "vitest";
import type { SessionSummary } from "../ui/src/api.js";
import { applySelectedSessionView, createSessionsRefresher, type RefreshTarget } from "../ui/src/sessionsRefresh.js";
import type { SessionTurnsView } from "../ui/src/sessionTurns.js";

/**
 * Neon T12: a session chosen by hand that is answered with HTTP 401 (kvdiff restarted with a new
 * token) also aborts a sessions refresh still in flight. Otherwise its late pre-restart snapshot
 * loaded turns from the server that refused, or, with an empty snapshot, cleared the sign-in notice.
 */

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

function harness() {
  const sessions = deferred<SessionSummary[]>();
  const log: string[] = [];
  let auth: boolean | null = null;
  const target: RefreshTarget = {
    fetchSessions: (signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        void sessions.promise.then(resolve);
      }),
    cancelTurns: () => {},
    loadTurns: async (id) => {
      log.push(`loadTurns:${String(id)}`);
      return { sessionId: id, turns: [], status: "ready", error: null } as unknown as SessionTurnsView;
    },
    getActiveSessionId: () => "S2",
    setActiveSessionId: () => {},
    setSessions: () => void log.push("setSessions"),
    selectTurn: () => {},
    resetFilters: () => {},
    setErrorMsg: () => {},
    setAuthNeeded: (b) => void (auth = b),
    setRefreshing: () => {},
    setLoaded: () => {},
    setUpdated: () => {},
    reconcile: { ambiguous: () => {}, settled: () => {}, cancel: () => {} },
  };
  const refresher = createSessionsRefresher(target);
  return { sessions, log, refresher, auth: () => auth, setAuth: (b: boolean) => void (auth = b) };
}

describe("T12: a selection answered with 401 aborts the refresh in flight", () => {
  it("an empty late snapshot does not clear the sign-in notice, and no turns are loaded", async () => {
    const h = harness();
    const run = h.refresher.refresh(true);
    applySelectedSessionView({ sessionId: "S2", turns: [], status: "unauthorized", error: null }, {
      setAuthNeeded: h.setAuth,
      setErrorMsg: () => {},
      selectWorst: () => {},
      reconcile: { cancel: () => {} },
      abortRefresh: () => h.refresher.abort(),
    });
    expect(h.auth()).toBe(true);
    h.sessions.resolve([]);
    await run;
    await settle();
    expect(h.auth()).toBe(true);
    expect(h.log).toEqual([]);
    expect(h.refresher.busy()).toBe(false);
  });

  it("control: a selection that loads leaves the refresh running", async () => {
    const h = harness();
    const run = h.refresher.refresh(true);
    const aborted: string[] = [];
    applySelectedSessionView({ sessionId: "S2", turns: [], status: "ready", error: null }, {
      setAuthNeeded: () => {},
      setErrorMsg: () => {},
      selectWorst: () => {},
      reconcile: { cancel: () => {} },
      abortRefresh: () => void aborted.push("abort"),
    });
    h.sessions.resolve([{ id: "S2", turnCount: 1 } as unknown as SessionSummary]);
    await run;
    expect(aborted).toEqual([]);
    expect(h.log).toEqual(["setSessions", "loadTurns:S2"]);
  });
});
