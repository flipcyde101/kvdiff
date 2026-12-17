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
  return t.diagnosis.kind !== "NONE" && t.diagnosis.kind !== "FIRST_TURN";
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

  const loadAll = async (preserveSelection = true) => {
    try {
      const list = await fetchSessions();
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
    } catch {
      // ignore transient polling/network errors
    }
  };

  useEffect(() => {
    void loadAll(false);
    return subscribeEvents((ev: TurnEventPayload) => {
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
    });
  }, []);

  const selectSession = async (id: string) => {
    activeSessionIdRef.current = id;
    setActiveSessionId(id);
    try {
      const tList = await fetchSessionTurns(id);
      setTurns(tList);
      const worstBreak = pickWorstBreak(tList);
      setSelectedTurnId(worstBreak?.id ?? tList[tList.length - 1]?.id ?? null);
    } catch {
      // ignore transient errors
    }
  };

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const selectedTurn = turns.find((t) => t.id === selectedTurnId) ?? null;
  const maxPrompt = Math.max(1, ...turns.map((t) => t.usage.totalPromptTokens));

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

      {activeSession && (
        <section class="kpis">
          <div class="kpi-card">
            <div class="kpi-label">Avg Cache Hit</div>
            <div class={`kpi-value ${activeSession.avgCacheHitRate >= 0.8 ? "text-green" : "text-amber"}`}>
              {Math.round(activeSession.avgCacheHitRate * 100)}%
            </div>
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
          <div class="waterfall-list">
            {turns.length === 0 ? (
              <div class="empty-state">
                Waiting for LLM API traffic on this proxy… Run <code>kvdiff -- claude</code> or <code>kvdiff --demo</code>.
              </div>
            ) : (
              turns.map((t) => {
                const isBreak = isBreakTurn(t);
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
                    <span class={`col-hit ${isBreak ? "text-red" : "text-green"}`}>
                      {Math.round(t.diagnosis.cacheHitRate * 100)}%
                    </span>
                    <span class="col-status">
                      {t.healed ? (
                        <span class="pill pill-cyan">HEALED</span>
                      ) : isBreak ? (
                        <span class="pill pill-red">{t.diagnosis.kind}</span>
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
