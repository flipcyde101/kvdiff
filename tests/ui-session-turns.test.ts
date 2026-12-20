import { afterEach, describe, expect, it, vi } from "vitest";
import { createTurnsLoader, turnsFor, type SessionTurnsView } from "../ui/src/sessionTurns.js";
import { fetchSessionTurns, UnauthorizedError } from "../ui/src/api.js";
import type { TurnSummary } from "../src/types.js";
import { deferred } from "./helpers/http.js";

function turn(sessionId: string, id: number): TurnSummary {
  return {
    id,
    sessionId,
    turnIndex: id,
    timestampMs: 0,
    provider: "anthropic",
    endpoint: "/v1/messages",
    model: "m",
    statusCode: 200,
    latencyMs: 1,
    healed: false,
    healChanges: [],
    usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 1 },
    costUsd: null,
    costStatus: "unpriced",
    diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: null, cacheHitRate: null },
  };
}

/** A fake turns endpoint whose answers the test releases one by one. */
function fakeFetch() {
  const calls: Array<{ id: string; signal: AbortSignal; answer: ReturnType<typeof deferred<TurnSummary[] | Error>> }> = [];
  const fetchTurns = (id: string, signal: AbortSignal) => {
    const answer = deferred<TurnSummary[] | Error>();
    calls.push({ id, signal, answer });
    return answer.promise.then((r) => {
      if (r instanceof Error) throw r;
      return r;
    });
  };
  return { calls, fetchTurns };
}

// M16: the turn list is keyed to the session it was loaded for, and a newer selection cancels the
// older request, so the screen never shows one session's turns under another session's heading.
describe("M16: session turn loading in the UI", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a slower, older request cannot overwrite the newer selection and is aborted", async () => {
    const { calls, fetchTurns } = fakeFetch();
    const views: SessionTurnsView[] = [];
    const loader = createTurnsLoader(fetchTurns, (v) => views.push(v));

    const a = loader.load("A");
    const b = loader.load("B");
    expect(calls[0].signal.aborted).toBe(true);
    expect(calls[1].signal.aborted).toBe(false);

    calls[1].answer.resolve([turn("B", 2)]);
    expect(await b).toMatchObject({ sessionId: "B", status: "ready" });
    calls[0].answer.resolve([turn("A", 1)]);
    expect(await a).toBeNull();

    const last = views[views.length - 1];
    expect(last.sessionId).toBe("B");
    expect(last.turns.map((t) => t.sessionId)).toEqual(["B"]);
    expect(views.some((v) => v.sessionId === "B" && v.turns.some((t) => t.sessionId === "A"))).toBe(false);
  });

  it("a failed load of another session shows no turns rather than the previous session's", async () => {
    const { calls, fetchTurns } = fakeFetch();
    let view: SessionTurnsView | null = null;
    const loader = createTurnsLoader(fetchTurns, (v) => (view = v));

    const a = loader.load("A");
    calls[0].answer.resolve([turn("A", 1)]);
    await a;
    expect(turnsFor(view!, "A")).toHaveLength(1);

    const b = loader.load("B");
    // While B loads, nothing from A is shown under B.
    expect(view).toMatchObject({ sessionId: "B", status: "loading", turns: [] });
    calls[1].answer.resolve(new Error("HTTP 500"));
    expect(await b).toMatchObject({ sessionId: "B", status: "error", error: "HTTP 500", turns: [] });
    expect(turnsFor(view!, "B")).toEqual([]);
    // turnsFor never returns a view's turns for a different active session.
    expect(turnsFor({ sessionId: "A", turns: [turn("A", 1)], status: "ready", error: null }, "B")).toEqual([]);
  });

  it("a failed refresh of the same session keeps that session's own turns and reports the error", async () => {
    const { calls, fetchTurns } = fakeFetch();
    let view: SessionTurnsView | null = null;
    const loader = createTurnsLoader(fetchTurns, (v) => (view = v));
    const first = loader.load("A");
    calls[0].answer.resolve([turn("A", 1)]);
    await first;
    const again = loader.load("A");
    expect(view).toMatchObject({ sessionId: "A", status: "loading" });
    expect(view!.turns).toHaveLength(1);
    calls[1].answer.resolve(new UnauthorizedError());
    expect(await again).toMatchObject({ sessionId: "A", status: "unauthorized", turns: [turn("A", 1)] });
  });

  it("live turns are appended only to the session they belong to", async () => {
    const { calls, fetchTurns } = fakeFetch();
    let view: SessionTurnsView | null = null;
    const loader = createTurnsLoader(fetchTurns, (v) => (view = v));
    const a = loader.load("A");
    calls[0].answer.resolve([turn("A", 1)]);
    await a;
    loader.appendTurn(turn("B", 9));
    loader.appendTurn(turn("A", 2));
    loader.appendTurn(turn("A", 2));
    expect(view!.turns.map((t) => t.id)).toEqual([1, 2]);
  });

  it("fetchSessionTurns passes the abort signal to fetch", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
      seen.push(init?.signal ?? undefined);
      return Promise.resolve(new Response("[]", { status: 200 }));
    });
    const ctrl = new AbortController();
    await fetchSessionTurns("A", ctrl.signal);
    expect(seen[0]).toBe(ctrl.signal);
  });
});
