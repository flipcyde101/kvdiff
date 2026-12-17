import { useEffect, useRef, useState } from "preact/hooks";
import {
  fetchSessions,
  fetchSessionTurns,
  subscribeEvents,
  type SessionSummary,
  type TurnEventPayload,
  type TurnSummary,
} from "./api.js";
import { DiffInspector } from "./DiffInspector.js";

function formatUsd(n: number): string {
  return `$${n.toFixed(n >= 1 ? 2 : 4)}`;
}

export function formatTokens(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

export function formatSeconds(ms: number): string {
  return ms >= 10_000 ? `${(ms / 1000).toFixed(0)} s` : `${(ms / 1000).toFixed(1)} s`;
}

function isBreakTurn(t: TurnSummary): boolean {
  return (
    t.diagnosis.kind !== "NONE" &&
    t.diagnosis.kind !== "FIRST_TURN" &&
    t.diagnosis.kind !== "USAGE_UNAVAILABLE"
  );
}

/** Worst break by dollars, then by re-read tokens (local models cost $0 but still burn time). */
function pickWorstBreak(list: TurnSummary[]): TurnSummary | undefined {
  return [...list]
    .filter(isBreakTurn)
    .sort(
      (a, b) =>
        b.diagnosis.wastedUsd - a.diagnosis.wastedUsd ||
        (b.diagnosis.wastedTokens ?? 0) - (a.diagnosis.wastedTokens ?? 0)
    )[0];
}

/** Waste column: dollars for paid APIs, re-read tokens and time for local servers, else latency. */
function formatTurnWaste(t: TurnSummary): string {
  const d = t.diagnosis;
  if (d.wastedUsd > 0) return `-${formatUsd(d.wastedUsd)}`;
  const tokens = d.wastedTokens ?? 0;
  if (tokens > 0) {
    const time = typeof d.wastedMs === "number" && d.wastedMs > 0 ? ` \u00b7 ${formatSeconds(d.wastedMs)}` : "";
    return `-${formatTokens(tokens)} tok${time}`;
  }
  return `${t.latencyMs}ms`;
}

export function App() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const [turns, setTurns] = useState<TurnSummary[]>([]);
  const [selectedTurnId, setSelectedTurnId] = useState<number | null>(null);
  const [breaksOnly, setBreaksOnly] = useState(false);
  const [modelFilter, setModelFilter] = useState<string>("all");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [streamDisconnected, setStreamDisconnected] = useState(false);

  const loadAll = async (preserveSelection = true) => {
    try {
      const list = await fetchSessions();
      setErrorMsg(null);
      setSessions(list);
      const currentActive = activeSessionIdRef.current;
      const targetId =
        preserveSelection && currentActive && list.some((s) => s.id === currentActive)
          ? currentActive
          : list[0]?.id ?? null;

      activeSessionIdRef.current = targetId;
      setActiveSessionId(targetId);
      if (!targetId) {
        setTurns([]);
        return;
      }
      const tList = await fetchSessionTurns(targetId);
      setTurns(tList);
      setSelectedTurnId((prev) => {
        if (preserveSelection && prev && tList.some((t) => t.id === prev)) return prev;
        // Auto-focus the worst cache break turn for instant 5-second clarity
        const worstBreak = pickWorstBreak(tList);
        return worstBreak?.id ?? tList[tList.length - 1]?.id ?? null;
      });
    } catch (err) {
      setErrorMsg(`Unable to reach kvdiff proxy API (${(err as Error).message}).`);
    }
  };

  useEffect(() => {
    void loadAll(false);
    return subscribeEvents(
      (ev: TurnEventPayload) => {
        setErrorMsg(null);
        if (!ev.turn || !ev.session) {
          void loadAll(true);
          return;
        }

        const incomingSession = ev.session;
        const incomingTurn = ev.turn;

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
          setTurns([incomingTurn]);
          setSelectedTurnId(incomingTurn.id);
          return;
        }

        if (currentActive === incomingTurn.sessionId) {
          setTurns((prev) => {
            if (prev.some((t) => t.id === incomingTurn.id)) return prev;
            return [...prev, incomingTurn];
          });
          setSelectedTurnId((prev) => prev ?? incomingTurn.id);
        }
      },
      (connected) => setStreamDisconnected(!connected)
    );
  }, []);

  const selectSession = async (id: string) => {
    activeSessionIdRef.current = id;
    setActiveSessionId(id);
    setModelFilter("all");
    try {
      const tList = await fetchSessionTurns(id);
      setErrorMsg(null);
      setTurns(tList);
      const worstBreak = pickWorstBreak(tList);
      setSelectedTurnId(worstBreak?.id ?? tList[tList.length - 1]?.id ?? null);
    } catch (err) {
      setErrorMsg(`Failed to load session turns (${(err as Error).message}).`);
    }
  };

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const models = Array.from(new Set(turns.map((t) => t.model)));
  const visibleTurns = turns.filter((t) => {
    if (breaksOnly && !isBreakTurn(t)) return false;
    if (modelFilter !== "all" && t.model !== modelFilter) return false;
    return true;
  });
  const selectedTurn = turns.find((t) => t.id === selectedTurnId) ?? null;
  const maxPrompt = Math.max(1, ...visibleTurns.map((t) => t.usage.totalPromptTokens));
  const displayHitRate = activeSession
    ? (activeSession.weightedCacheHitRate ?? activeSession.avgCacheHitRate)
    : 0;

  return (
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <span class="brand-dot" />
          <h1>kvdiff</h1>
          <span class="subtitle">Prompt-Cache Byte Diff &amp; Prefix Healer</span>
        </div>
        <div class="session-picker">
          <label for="sess">Session:</label>
          <select
            id="sess"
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
      </header>

      {(errorMsg || streamDisconnected) && (
        <div class="error-banner" role="alert">
          <span>{errorMsg ?? "Live SSE connection lost. Waiting to reconnect to kvdiff proxy..."}</span>
          <button type="button" class="retry-btn" onClick={() => void loadAll(true)}>
            Retry
          </button>
        </div>
      )}

      {activeSession && (
        <section class="kpis">
          <div class="kpi-card">
            <div class="kpi-label">Weighted Cache Hit</div>
            <div class={`kpi-value ${displayHitRate >= 0.8 ? "text-green" : "text-amber"}`}>
              {Math.round(displayHitRate * 100)}%
            </div>
            {Math.round(displayHitRate * 100) !== Math.round(activeSession.avgCacheHitRate * 100) && (
              <div class="kpi-sub">Turn avg: {Math.round(activeSession.avgCacheHitRate * 100)}%</div>
            )}
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Cache Breaks</div>
            <div class={`kpi-value ${activeSession.breakCount > 0 ? "text-red" : "text-green"}`}>
              {activeSession.breakCount}
            </div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Total Session Spend</div>
            <div class="kpi-value">{formatUsd(activeSession.totalCostUsd)}</div>
            {((activeSession.cacheReadCostUsd ?? 0) > 0 || (activeSession.cacheWriteCostUsd ?? 0) > 0) && (
              <div class="kpi-sub">
                Read {formatUsd(activeSession.cacheReadCostUsd ?? 0)} · Write{" "}
                {formatUsd(activeSession.cacheWriteCostUsd ?? 0)} · Uncached{" "}
                {formatUsd(activeSession.uncachedInputCostUsd ?? 0)}
              </div>
            )}
          </div>
          <div class="kpi-card kpi-danger">
            <div class="kpi-label">Wasted on Cache Misses</div>
            <div class="kpi-value text-red">
              {activeSession.totalWastedUsd > 0
                ? `-${formatUsd(activeSession.totalWastedUsd)}`
                : (activeSession.totalWastedTokens ?? 0) > 0
                  ? `${formatTokens(activeSession.totalWastedTokens)} tok`
                  : "$0.00"}
            </div>
            {(activeSession.totalWastedTokens ?? 0) > 0 && (
              <div class="kpi-sub">
                {formatTokens(activeSession.totalWastedTokens)} tokens re-read
                {(activeSession.totalWastedMs ?? 0) > 0 ? `, ${formatSeconds(activeSession.totalWastedMs)} of prompt processing` : ""}
              </div>
            )}
          </div>
        </section>
      )}

      <main class="workspace">
        <section class="waterfall-panel">
          <div class="panel-header">
            <h2>Turn Waterfall</h2>
            <div class="legend">
              <span><i class="swatch sw-green" /> Cache Read</span>
              <span><i class="swatch sw-amber" /> Cache Write</span>
              <span><i class="swatch sw-red" /> Uncached Input</span>
            </div>
          </div>
          {turns.length > 0 && (
            <div class="filter-bar">
              <button
                type="button"
                class={`filter-chip ${!breaksOnly ? "active" : ""}`}
                onClick={() => setBreaksOnly(false)}
              >
                All ({turns.length})
              </button>
              <button
                type="button"
                class={`filter-chip ${breaksOnly ? "active" : ""}`}
                onClick={() => setBreaksOnly(true)}
              >
                Breaks ({turns.filter(isBreakTurn).length})
              </button>
              {models.length > 1 && (
                <select
                  aria-label="Filter by model"
                  class="filter-select"
                  value={modelFilter}
                  onChange={(e) => setModelFilter((e.target as HTMLSelectElement).value)}
                >
                  <option value="all">All models ({models.length})</option>
                  {models.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}
          <div class="waterfall-list">
            {visibleTurns.length === 0 ? (
              <div class="empty-state">
                {turns.length === 0 ? (
                  <>Waiting for LLM API traffic on this proxy... Run <code>kvdiff -- claude</code> or <code>kvdiff --demo</code>.</>
                ) : (
                  <>No turns match the current filter.</>
                )}
              </div>
            ) : (
              visibleTurns.map((t) => {
                const isBreak = isBreakTurn(t);
                const isUnavailable = t.diagnosis.kind === "USAGE_UNAVAILABLE";
                const total = Math.max(1, t.usage.totalPromptTokens);
                const scale = (total / maxPrompt) * 100;
                const readPct = (t.usage.cacheReadTokens / total) * scale;
                const writePct = (t.usage.cacheWriteTokens / total) * scale;
                const uncachedPct = (t.usage.inputTokens / total) * scale;
                const selected = t.id === selectedTurnId;

                return (
                  <button
                    key={t.id}
                    type="button"
                    class={`turn-row ${selected ? "selected" : ""} ${isBreak ? "row-break" : ""}`}
                    onClick={() => setSelectedTurnId(t.id)}
                  >
                    <span class="col-turn">#{t.turnIndex}</span>
                    <span class="col-bar">
                      <span class="bar-track">
                        <span class="bar-seg seg-green" style={{ width: `${readPct}%` }} />
                        <span class="bar-seg seg-amber" style={{ width: `${writePct}%` }} />
                        <span class="bar-seg seg-red" style={{ width: `${uncachedPct}%` }} />
                      </span>
                    </span>
                    <span class={`col-hit ${isBreak ? "text-red" : isUnavailable ? "" : "text-green"}`}>
                      {isUnavailable ? "n/a" : `${Math.round(t.diagnosis.cacheHitRate * 100)}%`}
                    </span>
                    <span class="col-status">
                      {t.healed ? (
                        <span class="pill pill-cyan">HEALED</span>
                      ) : isBreak ? (
                        <span class="pill pill-red">{t.diagnosis.kind}</span>
                      ) : isUnavailable ? (
                        <span class="pill pill-muted">NO USAGE</span>
                      ) : (
                        <span class="pill pill-muted">{t.diagnosis.kind === "FIRST_TURN" ? "WARM" : "HIT"}</span>
                      )}
                    </span>
                    <span class="col-waste">
                      {formatTurnWaste(t)}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </section>

        <section class="inspector-panel">
          <DiffInspector turn={selectedTurn} />
        </section>
      </main>
    </div>
  );
}
