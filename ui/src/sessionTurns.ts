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

/**
 * Reconcile a snapshot with live turns that arrived while it was in flight, by stable turn id.
 * The snapshot was received last, so it wins for a turn both contain; live turns it lacks were
 * recorded after it was taken and are kept, in arrival order. Turns that are in neither (pruned on
 * the server) are gone.
 */
export function mergeTurns(snapshot: TurnSummary[], liveDuringLoad: TurnSummary[]): TurnSummary[] {
  const seen = new Set(snapshot.map((t) => t.id));
  const merged = [...snapshot];
  for (const t of liveDuringLoad) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    merged.push(t);
  }
  return merged;
}

/**
 * Same reconciliation for the session list. A live summary received during the request replaces the
 * snapshot's only when it counts more turns (it saw a turn the snapshot had not); on a tie the
 * snapshot, received last, wins. A session first seen live is added in front; a session the
 * snapshot no longer lists (pruned) is not brought back unless it was updated during the request.
 */
export function mergeSessions<S extends { id: string; turnCount: number }>(snapshot: S[], liveDuringRequest: S[]): S[] {
  const live = new Map(liveDuringRequest.map((s) => [s.id, s]));
  const merged = snapshot.map((s) => {
    const l = live.get(s.id);
    return l && l.turnCount > s.turnCount ? l : s;
  });
  const known = new Set(snapshot.map((s) => s.id));
  const added = [...live.values()].filter((s) => !known.has(s.id));
  return [...added.reverse(), ...merged];
}

/**
 * M16: whether a sessions snapshot overlapped live updates in a way the merge cannot order. A live
 * session the snapshot does not list may be new, or may have been deleted after the update; a live
 * session whose turn count differs from the snapshot's may be newer, or a replaced session that
 * reused the ID. Turn counts cannot tell these apart, so the caller refreshes again (see
 * `createReconcileScheduler`) until a snapshot has no ambiguous overlap; that one is the authority.
 */
export function sessionsNeedFollowUp<S extends { id: string; turnCount: number }>(snapshot: S[], liveDuringRequest: S[]): boolean {
  const byId = new Map(snapshot.map((s) => [s.id, s]));
  return liveDuringRequest.some((l) => {
    const s = byId.get(l.id);
    return !s || s.turnCount !== l.turnCount;
  });
}

export interface TurnsLoader {
  /**
   * Load a session's turns, cancelling any load still running. Resolves with the resulting view,
   * or null when a newer load superseded this one (its answer is dropped).
   */
  load(sessionId: string | null): Promise<SessionTurnsView | null>;
  /** Show these turns for a session directly (e.g. the first live turn of a new session). */
  replace(sessionId: string, turns: TurnSummary[]): void;
  /**
   * Add a live turn when it belongs to the session on screen and is not there yet. A turn that
   * arrives while a load of that session is in flight is also kept when the load completes.
   */
  appendTurn(turn: TurnSummary): void;
  /** Abort any load still running (on unmount). */
  cancel(): void;
  /** Bumped by every load, replace and cancel, so a caller can tell its load was overtaken after it resolved. */
  epoch(): number;
}

/**
 * A session chosen by hand: its view, or null when anything replaced or cancelled the load before
 * the caller resumes (Neon V13). A refresh answered with HTTP 401 cancels the turns in the same
 * event-loop turn a pre-restart load resolves; without this check that load's view still cleared
 * the sign-in notice.
 */
export async function loadSelection(loader: TurnsLoader, sessionId: string): Promise<SessionTurnsView | null> {
  const pending = loader.load(sessionId);
  const epoch = loader.epoch();
  const view = await pending;
  return loader.epoch() === epoch ? view : null;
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
  // Live turns received while the current load is in flight, merged into its snapshot.
  let liveDuringLoad: TurnSummary[] = [];
  let epoch = 0;
  const emit = (next: SessionTurnsView) => {
    view = next;
    onView(next);
  };
  // A reload of the same session keeps its turns while loading or after a failure; another
  // session starts empty.
  const ownTurns = (sessionId: string) => (view.sessionId === sessionId ? view.turns : []);

  return {
    async load(sessionId) {
      epoch++;
      inflight?.abort();
      inflight = null;
      if (sessionId === null) {
        emit(EMPTY_TURNS_VIEW);
        return view;
      }
      const ctrl = new AbortController();
      inflight = ctrl;
      liveDuringLoad = [];
      emit({ sessionId, turns: ownTurns(sessionId), status: "loading", error: null });
      try {
        const snapshot = await fetchTurns(sessionId, ctrl.signal);
        if (inflight !== ctrl) return null;
        inflight = null;
        const turns = mergeTurns(snapshot, liveDuringLoad);
        liveDuringLoad = [];
        emit({ sessionId, turns, status: "ready", error: null });
        return view;
      } catch (err) {
        if (inflight !== ctrl || ctrl.signal.aborted) return null;
        inflight = null;
        liveDuringLoad = [];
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
      epoch++;
      inflight?.abort();
      inflight = null;
      emit({ sessionId, turns, status: "ready", error: null });
    },
    appendTurn(turn) {
      if (view.sessionId !== turn.sessionId) return;
      if (inflight) liveDuringLoad.push(turn);
      if (view.turns.some((t) => t.id === turn.id)) return;
      emit({ ...view, turns: [...view.turns, turn] });
    },
    cancel() {
      epoch++;
      inflight?.abort();
      inflight = null;
    },
    epoch: () => epoch,
  };
}

export interface ReconcileScheduler {
  /** A completed refresh was ambiguous: run one more, unless one is already scheduled. */
  ambiguous(): void;
  /**
   * A completed refresh was unambiguous: any scheduled reconciliation is obsolete and dropped (C05),
   * and the next ambiguity starts from the base delay again.
   */
  settled(): void;
  /** Drop a scheduled run (on unmount). */
  cancel(): void;
}

/**
 * M16: coalesced reconciliation of the session list. Every completed refresh that is still
 * ambiguous (see `sessionsNeedFollowUp`), a follow-up included, schedules one more refresh; requests
 * while one is pending are coalesced into it. Consecutive ambiguous refreshes back off (base, x2,
 * x4, ... up to `maxDelayMs`) so sustained activity does not turn into a refresh loop, and an
 * unambiguous refresh resets the backoff and cancels the pending run (C05). A run that comes due
 * while `busy()` (a sessions fetch is already in flight) is skipped rather than started: starting
 * it would abort that newer fetch, whose own outcome reports ambiguity or settlement anyway.
 */
export function createReconcileScheduler(
  run: () => void,
  opts: { baseDelayMs?: number; maxDelayMs?: number; busy?: () => boolean } = {}
): ReconcileScheduler {
  const base = opts.baseDelayMs ?? 250;
  const max = opts.maxDelayMs ?? 10_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let streak = 0;
  return {
    ambiguous() {
      if (timer !== null) return;
      const delay = Math.min(max, base * 2 ** streak);
      streak++;
      timer = setTimeout(() => {
        timer = null;
        if (opts.busy?.()) return;
        run();
      }, delay);
    },
    settled() {
      streak = 0;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    cancel() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
