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

export async function fetchSessions(): Promise<SessionSummary[]> {
  const res = await fetch("/__kvdiff/api/sessions");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as SessionSummary[];
}

export async function fetchSessionTurns(sessionId: string): Promise<TurnSummary[]> {
  const res = await fetch(`/__kvdiff/api/sessions/${encodeURIComponent(sessionId)}/turns`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as TurnSummary[];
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
