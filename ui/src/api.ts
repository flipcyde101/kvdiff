import type { SessionSummary, TurnSummary } from "../../src/types.js";

export type { SessionSummary, TurnSummary };

export interface TurnEventPayload {
  type: "turn";
  sessionId: string;
  turnId: number;
  turnIndex: number;
  turn?: TurnSummary;
  session?: SessionSummary | null;
}

/** The session API answered 401: this browser has not opened the tokenized startup link. */
export class UnauthorizedError extends Error {
  constructor() {
    super("HTTP 401");
    this.name = "UnauthorizedError";
  }
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { credentials: "same-origin", signal });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

export function fetchSessions(signal?: AbortSignal): Promise<SessionSummary[]> {
  return getJson<SessionSummary[]>("/__kvdiff/api/sessions", signal);
}

/** Pass a signal so a newer selection can cancel this request (see sessionTurns.ts). */
export function fetchSessionTurns(sessionId: string, signal?: AbortSignal): Promise<TurnSummary[]> {
  return getJson<TurnSummary[]>(`/__kvdiff/api/sessions/${encodeURIComponent(sessionId)}/turns`, signal);
}

/** Delay before reopening a stream the browser closed for good: 2 s, doubling, at most 30 s. */
const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 30_000;

/**
 * Live turn events. The browser retries a dropped stream by itself, but gives up for good when the
 * server answers with an error status (a restarted kvdiff answers the old token with 401), so a
 * closed stream is reopened here with backoff until the caller stops it.
 */
export function subscribeEvents(
  onTurn: (ev: TurnEventPayload) => void,
  onConnectionChange?: (connected: boolean) => void
): () => void {
  let es: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delay = RECONNECT_BASE_MS;
  let stopped = false;

  const open = () => {
    timer = null;
    if (stopped) return;
    const source = new EventSource("/__kvdiff/api/events");
    es = source;
    source.onopen = () => {
      delay = RECONNECT_BASE_MS;
      onConnectionChange?.(true);
    };
    source.onerror = () => {
      onConnectionChange?.(false);
      if (source.readyState !== EventSource.CLOSED || stopped || timer) return;
      timer = setTimeout(open, delay);
      delay = Math.min(delay * 2, RECONNECT_MAX_MS);
    };
    source.onmessage = (ev) => {
      onConnectionChange?.(true);
      try {
        const data = JSON.parse(ev.data) as Partial<TurnEventPayload>;
        if (data.type === "turn" && typeof data.sessionId === "string") {
          onTurn(data as TurnEventPayload);
        }
      } catch {
        // ignore keepalives
      }
    };
  };

  open();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    es?.close();
  };
}
