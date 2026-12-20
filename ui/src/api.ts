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

export function subscribeEvents(
  onTurn: (ev: TurnEventPayload) => void,
  onConnectionChange?: (connected: boolean) => void
): () => void {
  const es = new EventSource("/__kvdiff/api/events");
  es.onopen = () => onConnectionChange?.(true);
  es.onerror = () => onConnectionChange?.(false);
  es.onmessage = (ev) => {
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
  return () => es.close();
}
