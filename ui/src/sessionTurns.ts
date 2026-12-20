import { UnauthorizedError, type TurnSummary } from "./api.js";

export type TurnsLoadStatus = "idle" | "loading" | "ready" | "error" | "unauthorized";

/** The turn list on screen, always tagged with the session it was loaded for. */
export interface SessionTurnsView {
  sessionId: string | null;
  turns: TurnSummary[];
  status: TurnsLoadStatus;
  error: string | null;
}

export const EMPTY_TURNS_VIEW: SessionTurnsView = { sessionId: null, turns: [], status: "idle", error: null };

/** Turns to display for the active session: a view loaded for any other session shows nothing. */
export function turnsFor(view: SessionTurnsView, activeSessionId: string | null): TurnSummary[] {
  return view.sessionId !== null && view.sessionId === activeSessionId ? view.turns : [];
}

export interface TurnsLoader {
  /**
   * Load a session's turns, cancelling any load still running. Resolves with the resulting view,
   * or null when a newer load superseded this one (its answer is dropped).
   */
  load(sessionId: string | null): Promise<SessionTurnsView | null>;
  /** Show these turns for a session directly (e.g. the first live turn of a new session). */
  replace(sessionId: string, turns: TurnSummary[]): void;
  /** Add a live turn when it belongs to the session on screen and is not there yet. */
  appendTurn(turn: TurnSummary): void;
  /** Abort any load still running (on unmount). */
  cancel(): void;
}

/**
 * Owner of the on-screen turn list. Every load gets its own AbortController; only the newest
 * load may change the view, and a view never carries turns from a session other than its own.
 */
export function createTurnsLoader(
  fetchTurns: (sessionId: string, signal: AbortSignal) => Promise<TurnSummary[]>,
  onView: (view: SessionTurnsView) => void
): TurnsLoader {
  let view: SessionTurnsView = EMPTY_TURNS_VIEW;
  let inflight: AbortController | null = null;
  const emit = (next: SessionTurnsView) => {
    view = next;
    onView(next);
  };
  // A reload of the same session keeps its turns while loading or after a failure; another
  // session starts empty.
  const ownTurns = (sessionId: string) => (view.sessionId === sessionId ? view.turns : []);

  return {
    async load(sessionId) {
      inflight?.abort();
      inflight = null;
      if (sessionId === null) {
        emit(EMPTY_TURNS_VIEW);
        return view;
      }
      const ctrl = new AbortController();
      inflight = ctrl;
      emit({ sessionId, turns: ownTurns(sessionId), status: "loading", error: null });
      try {
        const turns = await fetchTurns(sessionId, ctrl.signal);
        if (inflight !== ctrl) return null;
        inflight = null;
        emit({ sessionId, turns, status: "ready", error: null });
        return view;
      } catch (err) {
        if (inflight !== ctrl || ctrl.signal.aborted) return null;
        inflight = null;
        const unauthorized = err instanceof UnauthorizedError;
        emit({
          sessionId,
          turns: ownTurns(sessionId),
          status: unauthorized ? "unauthorized" : "error",
          error: unauthorized ? null : (err as Error).message,
        });
        return view;
      }
    },
    replace(sessionId, turns) {
      inflight?.abort();
      inflight = null;
      emit({ sessionId, turns, status: "ready", error: null });
    },
    appendTurn(turn) {
      if (view.sessionId !== turn.sessionId || view.turns.some((t) => t.id === turn.id)) return;
      emit({ ...view, turns: [...view.turns, turn] });
    },
    cancel() {
      inflight?.abort();
      inflight = null;
    },
  };
}
