import { UnauthorizedError, type SessionSummary, type TurnSummary } from "./api.js";
import { mergeSessions, sessionsNeedFollowUp, type SessionTurnsView } from "./sessionTurns.js";

/** What a refresh reads and changes on the screen. The App passes its state setters. */
export interface RefreshTarget {
  fetchSessions(signal: AbortSignal): Promise<SessionSummary[]>;
  /** Load a session's turns; null when a newer load replaced this one (see `TurnsLoader.load`). */
  loadTurns(sessionId: string | null): Promise<SessionTurnsView | null>;
  /** Cancel a turns load in flight, a session chosen by hand included (see `TurnsLoader.cancel`). */
  cancelTurns(): void;
  getActiveSessionId(): string | null;
  setActiveSessionId(id: string | null): void;
  setSessions(sessions: SessionSummary[]): void;
  /** Choose the turn to show from a freshly loaded list; `keepCurrent`: the one on screen may stay. */
  selectTurn(turns: TurnSummary[], keepCurrent: boolean): void;
  /** The refresh is moving the screen to another session: the turn filters chosen for the old one go (N37). */
  resetFilters(): void;
  setErrorMsg(message: string | null): void;
  setAuthNeeded(needed: boolean): void;
  setRefreshing(refreshing: boolean): void;
  /** The first refresh has finished, whatever its outcome. */
  setLoaded(): void;
  /** Fresh data is on screen. */
  setUpdated(): void;
  reconcile: { ambiguous(): void; settled(): void; cancel(): void };
}

/** What showing a session chosen by hand changes on the screen. */
export interface SelectionTarget {
  setAuthNeeded(needed: boolean): void;
  setErrorMsg(message: string | null): void;
  /** Choose the turn to show from the session's turns (the worst break, else the newest). */
  selectWorst(turns: TurnSummary[]): void;
  reconcile: { cancel(): void };
  /** Abort the sessions refresh in flight (see SessionsRefresher.abort). */
  abortRefresh(): void;
}

/**
 * Show the turns of a session chosen by hand. Null: a newer load replaced this one, so nothing
 * changes. HTTP 401 (kvdiff restarted with a new token) cancels any scheduled reconciliation, which
 * would only reach the server that refused (Neon S16, as a refresh does since R19), and aborts a
 * refresh in flight, whose late snapshot would load turns from that server or clear the sign-in
 * notice (Neon T12); a loaded session clears the sign-in notice.
 */
export function applySelectedSessionView(view: SessionTurnsView | null, t: SelectionTarget): void {
  if (!view) return;
  if (view.status === "unauthorized") {
    t.reconcile.cancel();
    t.abortRefresh();
    t.setAuthNeeded(true);
    return;
  }
  if (view.status === "error") {
    t.setErrorMsg(`Couldn't load that session (${view.error}).`);
    return;
  }
  t.setErrorMsg(null);
  t.setAuthNeeded(false);
  t.selectWorst(view.turns);
}

export interface SessionsRefresher {
  /** Reload the session list and the active session's turns. A newer call replaces an older one. */
  refresh(preserveSelection?: boolean): Promise<void>;
  /** True while a sessions request is in flight. */
  busy(): boolean;
  /** A session summary the event stream delivered: kept for a refresh that is in flight (M16). */
  noteLive(session: SessionSummary): void;
  /** Abort the refresh in flight (on unmount). */
  abort(): void;
}

/**
 * Owner of the session list refresh. Only the newest refresh may change the screen: N20, a refresh
 * that a newer one replaced (or that was aborted) checks again after everything it waited for,
 * the turns load included. Without that, an old refresh whose turns arrived late cleared the
 * sign-in notice a newer refresh had just raised (HTTP 401 after a restart) and stamped stale data
 * as fresh.
 */
export function createSessionsRefresher(t: RefreshTarget): SessionsRefresher {
  let request: AbortController | null = null;
  // Session summaries the event stream delivered while the sessions request was in flight (M16).
  let liveDuringRequest: Map<string, SessionSummary> | null = null;

  const refresh = async (preserveSelection = true): Promise<void> => {
    request?.abort();
    const ctrl = new AbortController();
    request = ctrl;
    const liveDuring = new Map<string, SessionSummary>();
    liveDuringRequest = liveDuring;
    t.setRefreshing(true);
    // M16: set when live updates overlapped this snapshot ambiguously (deletions, reused session
    // IDs); another refresh is then scheduled, and so on until a snapshot is unambiguous.
    let ambiguous: boolean | null = null;
    const replaced = () => request !== ctrl || ctrl.signal.aborted;
    // R19: a server that refused the token gets no more refreshes until the user signs in again.
    // Neon U11: nor does a turns load sent to it earlier (a session chosen by hand) get to clear the
    // notice with its pre-restart turns when it resolves late.
    const signInNeeded = () => {
      ambiguous = null;
      t.reconcile.cancel();
      t.cancelTurns();
      t.setAuthNeeded(true);
    };
    try {
      const snapshot = await t.fetchSessions(ctrl.signal);
      if (replaced()) return;
      // An older snapshot must not undo totals a live event already showed.
      const live = [...liveDuring.values()];
      const list = mergeSessions(snapshot, live);
      ambiguous = sessionsNeedFollowUp(snapshot, live);
      if (liveDuringRequest === liveDuring) liveDuringRequest = null;
      t.setErrorMsg(null);
      t.setSessions(list);
      const currentActive = t.getActiveSessionId();
      const targetId =
        preserveSelection && currentActive && list.some((s) => s.id === currentActive)
          ? currentActive
          : list[0]?.id ?? null;

      // N37: as when a session is chosen by hand. A model filter of the session that went away
      // would hide every turn of this one.
      if (targetId !== currentActive) t.resetFilters();
      t.setActiveSessionId(targetId);
      const view = await t.loadTurns(targetId);
      // Null: a newer selection or refresh replaced this load; its answer is dropped, and so is the
      // follow-up the snapshot asked for: the selection that replaced it owns the screen (Neon S16).
      if (!view) {
        ambiguous = null;
        return;
      }
      if (replaced()) return;
      if (view.status === "unauthorized") {
        signInNeeded();
        return;
      }
      if (view.status === "error") {
        t.setErrorMsg(`Can't reach the kvdiff proxy (${view.error}). Showing the last data received.`);
        return;
      }
      t.selectTurn(view.turns, preserveSelection);
      t.setUpdated();
      t.setAuthNeeded(false);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      if (err instanceof UnauthorizedError) {
        signInNeeded();
        return;
      }
      // Keep the last good data on screen and say what failed.
      t.setErrorMsg(`Can't reach the kvdiff proxy (${(err as Error).message}). Showing the last data received.`);
    } finally {
      if (liveDuringRequest === liveDuring) liveDuringRequest = null;
      if (request === ctrl) {
        request = null;
        t.setLoaded();
        t.setRefreshing(false);
        if (ambiguous === true && !ctrl.signal.aborted) t.reconcile.ambiguous();
        else if (ambiguous === false) t.reconcile.settled();
      }
    }
  };

  return {
    refresh,
    busy: () => request !== null,
    noteLive: (session) => void liveDuringRequest?.set(session.id, session),
    abort: () => request?.abort(),
  };
}
