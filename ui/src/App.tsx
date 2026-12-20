import { useEffect, useRef, useState } from "preact/hooks";
import {
  fetchSessions,
  fetchSessionTurns,
  subscribeEvents,
  UnauthorizedError,
  type SessionSummary,
  type TurnEventPayload,
  type TurnSummary,
} from "./api.js";
import { DiffInspector } from "./DiffInspector.js";
import { shouldScrollToInspector } from "./layout.js";
import { startRecoveryProbe } from "./recoveryProbe.js";
import {
  createReconcileScheduler,
  createTurnsLoader,
  EMPTY_TURNS_VIEW,
  mergeSessions,
  sessionsNeedFollowUp,
  turnsFor,
  type ReconcileScheduler,
  type SessionTurnsView,
  type TurnsLoader,
} from "./sessionTurns.js";
import {
  compactionCountLabel,
  compactionRecacheLabel,
  costBreakdownLabel,
  costLabel,
  formatSeconds,
  generationLabel,
  formatTokens,
  formatUsd,
  hitLabel,
  isBreakTurn,
  sessionSpendLabel,
  sessionWastedLabel,
  turnTags,
  usageBar,
} from "./labels.js";

export { formatSeconds, formatTokens };

/** Worst break by dollars, then by re-read tokens (local models cost $0 but still burn time). */
function pickWorstBreak(list: TurnSummary[]): TurnSummary | undefined {
  return [...list]
    .filter(isBreakTurn)
    .sort(
      (a, b) =>
        (b.diagnosis.wastedUsd ?? 0) - (a.diagnosis.wastedUsd ?? 0) ||
        (b.diagnosis.wastedTokens ?? 0) - (a.diagnosis.wastedTokens ?? 0)
    )[0];
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}

export function App() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  // Turns are always tagged with the session they were loaded for (see sessionTurns.ts).
  const [turnsView, setTurnsView] = useState<SessionTurnsView>(EMPTY_TURNS_VIEW);
  const loaderRef = useRef<TurnsLoader | null>(null);
  if (!loaderRef.current) loaderRef.current = createTurnsLoader(fetchSessionTurns, setTurnsView);
  const loader = loaderRef.current;
  const sessionsRequest = useRef<AbortController | null>(null);
  // Session summaries the event stream delivered while the sessions request was in flight (M16).
  const liveSessionsDuringRequest = useRef<Map<string, SessionSummary> | null>(null);
  const [selectedTurnId, setSelectedTurnId] = useState<number | null>(null);
  const [breaksOnly, setBreaksOnly] = useState(false);
  const [modelFilter, setModelFilter] = useState<string>("all");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [authNeeded, setAuthNeeded] = useState(false);
  const [streamDisconnected, setStreamDisconnected] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdate, setLastUpdate] = useState<number | null>(null);
  const [, setTick] = useState(0);
  const inspectorRef = useRef<HTMLElement | null>(null);
  const turnsColRef = useRef<HTMLElement | null>(null);
  // Set by a click on a turn; the scroll waits for the new inspector content to render (N8).
  const scrollToInspectorPending = useRef(false);
  const streamWasDown = useRef(false);

  // M16: an ambiguous refresh (follow-ups included) schedules a coalesced one, with backoff.
  const reconcileRef = useRef<ReconcileScheduler | null>(null);
  // C05: a run that comes due during an active sessions fetch leaves it alone (see the scheduler).
  if (!reconcileRef.current) {
    reconcileRef.current = createReconcileScheduler(() => void loadAll(true), { busy: () => sessionsRequest.current !== null });
  }
  const reconcile = reconcileRef.current;

  const loadAll = async (preserveSelection = true): Promise<void> => {
    sessionsRequest.current?.abort();
    const ctrl = new AbortController();
    sessionsRequest.current = ctrl;
    const liveDuring = new Map<string, SessionSummary>();
    liveSessionsDuringRequest.current = liveDuring;
    setRefreshing(true);
    // M16: set when live updates overlapped this snapshot ambiguously (deletions, reused session
    // IDs); another refresh is then scheduled, and so on until a snapshot is unambiguous.
    let ambiguous: boolean | null = null;
    try {
      const snapshot = await fetchSessions(ctrl.signal);
      if (sessionsRequest.current !== ctrl) return;
      // An older snapshot must not undo totals a live event already showed.
      const live = [...liveDuring.values()];
      const list = mergeSessions(snapshot, live);
      ambiguous = sessionsNeedFollowUp(snapshot, live);
      if (liveSessionsDuringRequest.current === liveDuring) liveSessionsDuringRequest.current = null;
      setErrorMsg(null);
      setSessions(list);
      const currentActive = activeSessionIdRef.current;
      const targetId =
        preserveSelection && currentActive && list.some((s) => s.id === currentActive)
          ? currentActive
          : list[0]?.id ?? null;

      activeSessionIdRef.current = targetId;
      setActiveSessionId(targetId);
      const view = await loader.load(targetId);
      // Null: a newer selection or refresh replaced this load; its answer is dropped.
      if (!view) return;
      if (view.status === "unauthorized") {
        setAuthNeeded(true);
        return;
      }
      if (view.status === "error") {
        setErrorMsg(`Can't reach the kvdiff proxy (${view.error}). Showing the last data received.`);
        return;
      }
      const tList = view.turns;
      setSelectedTurnId((prev) => {
        if (preserveSelection && prev && tList.some((t) => t.id === prev)) return prev;
        return pickWorstBreak(tList)?.id ?? tList[tList.length - 1]?.id ?? null;
      });
      setLastUpdate(Date.now());
      setAuthNeeded(false);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      if (err instanceof UnauthorizedError) {
        setAuthNeeded(true);
        return;
      }
      // Keep the last good data on screen and say what failed.
      setErrorMsg(`Can't reach the kvdiff proxy (${(err as Error).message}). Showing the last data received.`);
    } finally {
      if (liveSessionsDuringRequest.current === liveDuring) liveSessionsDuringRequest.current = null;
      if (sessionsRequest.current === ctrl) {
        sessionsRequest.current = null;
        setLoaded(true);
        setRefreshing(false);
        if (ambiguous === true && !ctrl.signal.aborted) reconcile.ambiguous();
        else if (ambiguous === false) reconcile.settled();
      }
    }
  };

  useEffect(() => {
    void loadAll(false);
    const timer = setInterval(() => setTick((n) => n + 1), 15_000);
    const unsubscribe = subscribeEvents(
      (ev: TurnEventPayload) => {
        setErrorMsg(null);
        setLastUpdate(Date.now());
        if (!ev.turn || !ev.session) {
          void loadAll(true);
          return;
        }
        const incomingSession = ev.session;
        const incomingTurn = ev.turn;
        liveSessionsDuringRequest.current?.set(incomingSession.id, incomingSession);

        setSessions((prev) => {
          const idx = prev.findIndex((s) => s.id === incomingSession.id);
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = incomingSession;
            return next;
          }
          return [incomingSession, ...prev];
        });

        const currentActive = activeSessionIdRef.current;
        if (!currentActive) {
          activeSessionIdRef.current = incomingSession.id;
          setActiveSessionId(incomingSession.id);
          loader.replace(incomingSession.id, [incomingTurn]);
          setSelectedTurnId(incomingTurn.id);
          return;
        }
        if (currentActive === incomingTurn.sessionId) {
          loader.appendTurn(incomingTurn);
          setSelectedTurnId((prev) => prev ?? incomingTurn.id);
        }
      },
      (connected) => {
        setStreamDisconnected(!connected);
        // The browser reconnects the stream by itself; reload once when it comes back so nothing is missed.
        if (!connected) streamWasDown.current = true;
        else if (streamWasDown.current) {
          streamWasDown.current = false;
          void loadAll(true);
        }
      }
    );
    return () => {
      clearInterval(timer);
      unsubscribe();
      loader.cancel();
      reconcile.cancel();
      sessionsRequest.current?.abort();
    };
  }, []);

  // While the live stream is down, check the API every few seconds so the notice's "Retrying" is
  // true: a server that came back refreshes the data, and a restarted kvdiff (new token, HTTP 401)
  // switches to the "needs the new startup link" state instead of waiting forever.
  useEffect(() => {
    if (!streamDisconnected || authNeeded) return;
    // A09: a tick is skipped while any sessions request is still outstanding.
    return startRecoveryProbe(() => loadAll(true), { intervalMs: 5_000, isBusy: () => sessionsRequest.current !== null });
  }, [streamDisconnected, authNeeded]);

  const selectSession = async (id: string) => {
    activeSessionIdRef.current = id;
    setActiveSessionId(id);
    setModelFilter("all");
    setBreaksOnly(false);
    setSelectedTurnId(null);
    // Cancels any earlier load; the list shows nothing from the previous session meanwhile.
    const view = await loader.load(id);
    if (!view) return;
    if (view.status === "unauthorized") {
      setAuthNeeded(true);
      return;
    }
    if (view.status === "error") {
      setErrorMsg(`Couldn't load that session (${view.error}).`);
      return;
    }
    setErrorMsg(null);
    setSelectedTurnId(pickWorstBreak(view.turns)?.id ?? view.turns[view.turns.length - 1]?.id ?? null);
  };

  // N8: the decision comes from the rendered layout. Side by side the page stays put and the
  // inspector's own scroll goes back to its top; stacked, the inspector is brought into view.
  const revealInspector = () => {
    const insp = inspectorRef.current;
    const col = turnsColRef.current;
    if (!insp || !col) return;
    insp.scrollTop = 0;
    if (shouldScrollToInspector(col.getBoundingClientRect(), insp.getBoundingClientRect(), window.innerHeight)) {
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      insp.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
    }
  };

  const selectTurn = (id: number) => {
    if (id === selectedTurnId) {
      revealInspector();
      return;
    }
    // Wait for the new details to render so the page height is final before scrolling.
    scrollToInspectorPending.current = true;
    setSelectedTurnId(id);
  };

  useEffect(() => {
    if (!scrollToInspectorPending.current) return;
    scrollToInspectorPending.current = false;
    revealInspector();
  }, [selectedTurnId]);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const turns = turnsFor(turnsView, activeSessionId);
  const turnsLoading = turnsView.status === "loading" && turnsView.sessionId === activeSessionId;
  const models = Array.from(new Set(turns.map((t) => t.model)));
  const providers = Array.from(new Set(turns.map((t) => t.provider)));
  const breakCount = turns.filter(isBreakTurn).length;
  const visibleTurns = turns.filter((t) => {
    if (breaksOnly && !isBreakTurn(t)) return false;
    if (modelFilter !== "all" && t.model !== modelFilter) return false;
    return true;
  });
  const filtered = breaksOnly || modelFilter !== "all";
  const selectedTurn = turns.find((t) => t.id === selectedTurnId) ?? null;
  const maxPrompt = Math.max(
    1,
    ...visibleTurns.filter((t) => usageBar(t.usage).known).map((t) => t.usage.totalPromptTokens)
  );
  const hitRate = activeSession ? activeSession.weightedCacheHitRate : null;
  const stale = Boolean(errorMsg) || streamDisconnected;
  const liveText = !loaded
    ? "Connecting"
    : authNeeded
      ? "Needs startup link"
      : stale
      ? "Reconnecting"
      : lastUpdate
        ? `Live · ${ago(lastUpdate)}`
        : "Live";

  const wasted = activeSession ? sessionWastedLabel(activeSession) : null;
  const spend = activeSession ? sessionSpendLabel(activeSession) : null;
  const breakdown = activeSession ? costBreakdownLabel(activeSession) : null;
  const compactions = activeSession ? compactionCountLabel(activeSession.compactionCount ?? 0) : null;
  const recache = activeSession ? compactionRecacheLabel(activeSession) : null;

  return (
    <div class="shell">
      <header class="mast">
        <div class="top">
          <a class="wordmark" href="/" aria-label="kvdiff home">
            <img src="/assets/brand/mark.svg" width="30" height="31" alt="" />
            <span>kvdiff</span>
          </a>
          <span class="by">
            by <b>CydeWork Labs</b>
          </span>
          <span class={`live ${stale || !loaded ? "stale" : ""}`} role="status">
            {liveText}
          </span>
          <button
            type="button"
            class="icon-btn"
            aria-label="Refresh sessions"
            disabled={refreshing}
            onClick={() => void loadAll(true)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M20 11a8 8 0 1 0-2 6M20 4v7h-7" />
            </svg>
          </button>
        </div>

        <div class="kicker">
          Prompt cache{providers.length > 0 ? ` / ${providers.join(" + ")}` : ""}
          {models.length === 1 ? ` / ${models[0]}` : models.length > 1 ? ` / ${models.length} models` : ""}
        </div>
        <h1 class="title">{activeSession ? activeSession.label : authNeeded ? "Sessions locked" : loaded ? "No sessions yet" : "Loading sessions"}</h1>
        <p class="sub">
          {activeSession ? (
            <>
              <strong>{activeSession.turnCount}</strong> turns ·{" "}
              {activeSession.breakCount > 0 ? (
                <span class="hot">
                  {activeSession.breakCount} cache {activeSession.breakCount === 1 ? "break" : "breaks"}
                </span>
              ) : (
                "no cache breaks"
              )}
              {compactions && <> · {compactions}</>}
              {(activeSession.knownWastedUsd ?? 0) > 0 && (
                <>
                  {" "}
                  · {formatUsd(activeSession.knownWastedUsd ?? 0)}
                  {activeSession.unpricedWasteTurnCount > 0 ? " known" : ""} re-paid on misses
                </>
              )}
            </>
          ) : authNeeded ? (
            "This browser has not been signed in to this kvdiff run."
          ) : loaded ? (
            <>
              Point an agent at this proxy to start recording. Run <code>kvdiff -- claude</code> or{" "}
              <code>kvdiff --demo</code>.
            </>
          ) : (
            "Reading the local session store…"
          )}
        </p>

        {sessions.length > 1 && (
          <div class="session-row">
            <label class="field-label" for="sess">
              Session
            </label>
            <select
              id="sess"
              class="field"
              value={activeSessionId ?? ""}
              onChange={(e) => void selectSession((e.target as HTMLSelectElement).value)}
            >
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label} ({s.turnCount} turns)
                </option>
              ))}
            </select>
          </div>
        )}
      </header>

      {authNeeded && loaded && (
        <div class="notice" role="alert">
          <span>
            This page needs the link kvdiff printed when it started. Open the <code>?token=</code> link from the
            terminal running kvdiff; a restart prints a new one.
          </span>
          <button type="button" class="text-btn" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      )}

      {stale && loaded && !authNeeded && (
        <div class="notice" role="alert">
          <span>{errorMsg ?? "Live updates paused: the connection to the kvdiff proxy dropped. Retrying."}</span>
          <button type="button" class="text-btn" onClick={() => void loadAll(true)}>
            Retry now
          </button>
        </div>
      )}

      {activeSession && (
        <section class="stats" aria-label="Session summary">
          <div class="stat">
            <span class="stat-label">Cache hit</span>
            <span class="stat-value">{hitRate === null ? "–" : `${Math.round(hitRate * 100)}%`}</span>
            <span class="stat-note">
              {hitRate === null ? (
                "No measured turns after warm-up yet"
              ) : (
                <>
                  Token-weighted over {activeSession.hitRateTurnCount}{" "}
                  {activeSession.hitRateTurnCount === 1 ? "turn" : "turns"}
                  {activeSession.avgCacheHitRate !== null &&
                    Math.round(hitRate * 100) !== Math.round(activeSession.avgCacheHitRate * 100) &&
                    ` · turn average ${Math.round(activeSession.avgCacheHitRate * 100)}%`}
                </>
              )}
            </span>
          </div>
          <div class={`stat ${activeSession.breakCount > 0 ? "hot" : ""}`}>
            <span class="stat-label">Cache breaks</span>
            <span class="stat-value">{activeSession.breakCount}</span>
            <span class="stat-note">Turns that re-sent a cached prefix</span>
            {compactions && <span class="stat-note">Not counted: {compactions}</span>}
          </div>
          <div class="stat">
            <span class="stat-label">Session spend</span>
            <span class="stat-value">{spend?.value}</span>
            {spend?.note && <span class="stat-note">{spend.note}</span>}
            {breakdown && <span class="stat-note">{breakdown}</span>}
          </div>
          <div class={`stat ${(activeSession.knownWastedUsd ?? 0) > 0 || (activeSession.totalWastedTokens ?? 0) > 0 ? "hot" : ""}`}>
            <span class="stat-label">Lost to misses</span>
            <span class={`stat-value ${wasted?.tone === "muted" ? "muted" : ""}`}>{wasted?.value}</span>
            {wasted?.unpricedNote && <span class="stat-note">{wasted.unpricedNote}</span>}
            {(activeSession.totalWastedTokens ?? 0) > 0 && (
              <span class="stat-note">
                {formatTokens(activeSession.totalWastedTokens)} tokens re-read
                {(activeSession.totalWastedMs ?? 0) > 0 ? ` · ${formatSeconds(activeSession.totalWastedMs)} of prompt processing` : ""}
              </span>
            )}
            {recache && <span class="stat-note stat-note-expected">{recache}</span>}
          </div>
        </section>
      )}

      <main class="workspace">
        <section class="turns-col" aria-labelledby="turns-h" ref={turnsColRef}>
          <div class="section-head">
            <h2 id="turns-h">Turns</h2>
          </div>
          <div class="legend" aria-hidden="true">
            <span>
              <i class="sw sw-read" /> Cache read
            </span>
            <span>
              <i class="sw sw-write" /> Cache write
            </span>
            <span>
              <i class="sw sw-uncached" /> Uncached input
            </span>
          </div>
          {turns.length > 0 && (
            <div class="filters">
              <button type="button" class="chip" aria-pressed={!breaksOnly} onClick={() => setBreaksOnly(false)}>
                All {turns.length}
              </button>
              <button type="button" class="chip" aria-pressed={breaksOnly} onClick={() => setBreaksOnly(true)}>
                Breaks {breakCount}
              </button>
              {models.length > 1 && (
                <select
                  aria-label="Filter by model"
                  class="field"
                  value={modelFilter}
                  onChange={(e) => setModelFilter((e.target as HTMLSelectElement).value)}
                >
                  <option value="all">All models</option>
                  {models.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              )}
              <span class="count" aria-live="polite">
                {visibleTurns.length === turns.length
                  ? `${turns.length} turns`
                  : `${visibleTurns.length} of ${turns.length} turns`}
              </span>
              {filtered && (
                <button
                  type="button"
                  class="text-btn"
                  onClick={() => {
                    setBreaksOnly(false);
                    setModelFilter("all");
                  }}
                >
                  Clear filters
                </button>
              )}
            </div>
          )}

          {visibleTurns.length === 0 ? (
            <p class="empty">
              {authNeeded && turns.length === 0 ? (
                <>Session data appears here after you open the link kvdiff printed when it started.</>
              ) : turns.length === 0 && turnsLoading ? (
                <>Loading this session's turns…</>
              ) : turns.length === 0 && turnsView.status === "error" ? (
                <>This session's turns could not be loaded. Use Retry now above.</>
              ) : turns.length === 0 ? (
                <>
                  Waiting for API traffic. Run <code>kvdiff -- claude</code>, or <code>kvdiff --demo</code> to see a
                  recorded session.
                </>
              ) : (
                <>No turns match these filters.</>
              )}
            </p>
          ) : (
            <ol class="turns">
              {visibleTurns.map((t) => {
                const isBreak = isBreakTurn(t);
                const bar = usageBar(t.usage);
                const scale = (Math.max(1, t.usage.totalPromptTokens) / maxPrompt) * 100;
                const hit = hitLabel(t);
                const gen = generationLabel(t);
                const tags = turnTags(t);
                return (
                  <li key={t.id}>
                    <button
                      type="button"
                      class={`turn ${isBreak ? "break" : ""} ${gen ? "incomplete" : ""}`}
                      aria-current={t.id === selectedTurnId}
                      aria-label={`Turn ${t.turnIndex}: ${gen ? `${gen.text}, partial usage, ` : ""}${tags.filter((tag) => tag.tone !== "incomplete").map((tag) => tag.text).join(", ") || "Cache hit"}, ${hit.text === "n/a" || hit.text === "–" ? "no hit rate" : `${hit.text.replace("~", "about ")} cache hit`}, ${costLabel(t).replace("~", "about ")}`}
                      onClick={() => selectTurn(t.id)}
                    >
                      <span class="t-index">{t.turnIndex}</span>
                      {bar.known ? (
                        <span class="bar" aria-hidden="true">
                          <i class="seg-read" style={{ width: `${bar.read * scale}%` }} />
                          <i class="seg-write" style={{ width: `${bar.write * scale}%` }} />
                          <i class="seg-uncached" style={{ width: `${bar.uncached * scale}%` }} />
                        </span>
                      ) : (
                        // Counters not reported: no split is drawn from stand-in zeros.
                        <span class="bar bar-unknown" aria-hidden="true" title="Usage counters not reported" />
                      )}
                      <span class={`t-hit ${hit.tone}`}>{hit.text}</span>
                      {tags.length > 0 ? (
                        // A12: healing, generation status and the diagnosis each get their own tag.
                        <span class="tags">
                          {tags.map((tag) => (
                            <span key={tag.text} class={`tag ${tag.tone === "plain" ? "" : tag.tone}`}>
                              {tag.text}
                            </span>
                          ))}
                        </span>
                      ) : (
                        <span class="tag-none" aria-hidden="true" />
                      )}
                      <span class="t-cost">{costLabel(t)}</span>
                    </button>
                  </li>
                );
              })}
            </ol>
          )}
        </section>

        <section class="inspector" aria-label="Turn details" ref={inspectorRef}>
          <DiffInspector turn={selectedTurn} />
        </section>
      </main>

      <footer class="foot">
        <span>kvdiff · local only, nothing leaves this machine except your own API traffic</span>
        <a href="https://github.com/flipcyde101/kvdiff" target="_blank" rel="noopener noreferrer">
          GitHub ↗
        </a>
        <a href="https://www.cydeworklabs.com/" target="_blank" rel="noopener noreferrer">
          CydeWork Labs ↗
        </a>
      </footer>
    </div>
  );
}
