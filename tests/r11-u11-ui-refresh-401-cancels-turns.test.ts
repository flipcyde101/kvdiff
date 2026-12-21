import { describe, expect, it } from "vitest";
import { UnauthorizedError, type TurnSummary } from "../ui/src/api.js";
import { applySelectedSessionView, createSessionsRefresher, type RefreshTarget } from "../ui/src/sessionsRefresh.js";
import { createTurnsLoader } from "../ui/src/sessionTurns.js";

/**
 * Neon U11, the counterpart of T12: a sessions refresh answered with HTTP 401 (kvdiff restarted with
 * a new token) also cancels a session's turns load still in flight. Otherwise that load, sent to the
 * server before the restart, resolved afterwards and cleared the sign-in notice with stale turns.
 */

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

function harness(refreshFails: boolean) {
  const turns = deferred<TurnSummary[]>();
  let auth: boolean | null = null;
  const selected: string[] = [];
  const loader = createTurnsLoader(
    (_id, signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        void turns.promise.then(resolve);
      }),
    () => {}
  );
  const target: RefreshTarget = {
    fetchSessions: async () => {
      if (refreshFails) throw new UnauthorizedError();
      return [];
    },
    loadTurns: (id) => loader.load(id),
    cancelTurns: () => loader.cancel(),
    getActiveSessionId: () => "S2",
    setActiveSessionId: () => {},
    setSessions: () => {},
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
  const select = async () =>
    applySelectedSessionView(await loader.load("S2"), {
      setAuthNeeded: (b) => void (auth = b),
      setErrorMsg: () => {},
      selectWorst: (t) => void selected.push(...t.map((x) => String(x.id))),
      reconcile: { cancel: () => {} },
      abortRefresh: () => refresher.abort(),
    });
  return { turns, refresher, select, auth: () => auth, selected };
}

describe("U11: a refresh answered with 401 cancels the turns load in flight", () => {
  it("the pre-restart load resolving late does not clear the sign-in notice or show its turns", async () => {
    const h = harness(true);
    const selection = h.select();
    await h.refresher.refresh(true);
    expect(h.auth()).toBe(true);
    h.turns.resolve([{ id: 7 } as unknown as TurnSummary]);
    await selection;
    expect(h.auth()).toBe(true);
    expect(h.selected).toEqual([]);
  });

  it("control: without the 401 the selection's turns are shown", async () => {
    const h = harness(false);
    const selection = h.select();
    h.turns.resolve([{ id: 7 } as unknown as TurnSummary]);
    await selection;
    expect(h.auth()).toBe(false);
    expect(h.selected).toEqual(["7"]);
  });
});
