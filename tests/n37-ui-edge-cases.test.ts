import { describe, expect, it } from "vitest";
import type { SessionSummary, TurnSummary } from "../ui/src/api.js";
import { maxPromptTokens } from "../ui/src/labels.js";
import { createSessionsRefresher, type RefreshTarget } from "../ui/src/sessionsRefresh.js";
import type { SessionTurnsView } from "../ui/src/sessionTurns.js";
import { turn as uiTurn } from "./helpers/field-fixtures.js";

/**
 * N37, two UI edge cases.
 * 1. A refresh that moves to another session (the active one was pruned) kept the filters of the
 *    old one, unlike choosing a session by hand: a model filter for a model the new session does
 *    not have showed "No turns match these filters."
 * 2. The bar scale was Math.max(1, ...list): spreading a very long turn list as arguments throws
 *    RangeError (call stack) and takes the whole page down.
 */

const session = (id: string) => ({ id, turnCount: 1 }) as unknown as SessionSummary;
const ready = (sessionId: string): SessionTurnsView => ({ sessionId, turns: [], status: "ready", error: null });

function screen(active: string | null, sessions: SessionSummary[]) {
  const state = { active, filterResets: 0, activeAtReset: [] as Array<string | null> };
  const target: RefreshTarget = {
    fetchSessions: async () => sessions,
    cancelTurns: () => {},
    loadTurns: async (sessionId) => ready(sessionId ?? ""),
    getActiveSessionId: () => state.active,
    setActiveSessionId: (id) => void (state.active = id),
    setSessions: () => {},
    selectTurn: () => {},
    resetFilters: () => {
      state.filterResets++;
      state.activeAtReset.push(state.active);
    },
    setErrorMsg: () => {},
    setAuthNeeded: () => {},
    setRefreshing: () => {},
    setLoaded: () => {},
    setUpdated: () => {},
    reconcile: { ambiguous: () => {}, settled: () => {}, cancel: () => {} },
  };
  return { state, refresher: createSessionsRefresher(target) };
}

describe("N37: filters follow the session", () => {
  it("a refresh that falls back to another session clears the filters", async () => {
    const { state, refresher } = screen("pruned", [session("b"), session("c")]);
    await refresher.refresh(true);
    expect(state.active).toBe("b");
    expect(state.filterResets).toBe(1);
  });

  it("a refresh that keeps the session keeps the filters", async () => {
    const { state, refresher } = screen("b", [session("a"), session("b")]);
    await refresher.refresh(true);
    await refresher.refresh(true);
    expect(state.active).toBe("b");
    expect(state.filterResets).toBe(0);
  });

  it("a refresh that does not preserve the selection and lands on another session clears them too", async () => {
    const { state, refresher } = screen("b", [session("a"), session("b")]);
    await refresher.refresh(false);
    expect(state.active).toBe("a");
    expect(state.filterResets).toBe(1);
    await refresher.refresh(false); // already on "a": nothing to clear
    expect(state.filterResets).toBe(1);
  });

  it("the last session going away clears them as well", async () => {
    const { state, refresher } = screen("gone", []);
    await refresher.refresh(true);
    expect(state.active).toBeNull();
    expect(state.filterResets).toBe(1);
  });
});

describe("N37: the bar scale of a very long session", () => {
  const withPrompt = (id: number, totalPromptTokens: number, reported = true): TurnSummary => {
    const t = uiTurn(id);
    return {
      ...t,
      usage: {
        ...t.usage,
        inputTokens: totalPromptTokens,
        cacheReadTokens: 0,
        totalPromptTokens,
        reported: { prompt: reported, cacheRead: reported, cacheWrite: reported, output: true },
      },
    } as TurnSummary;
  };

  it("is the largest known prompt, at least 1", () => {
    expect(maxPromptTokens([])).toBe(1);
    expect(maxPromptTokens([withPrompt(1, 300), withPrompt(2, 9000), withPrompt(3, 12)])).toBe(9000);
    // a turn whose prompt counters were not reported has no bar and does not set the scale
    expect(maxPromptTokens([withPrompt(1, 300), withPrompt(2, 9000, false)])).toBe(300);
    expect(maxPromptTokens([withPrompt(1, 0)])).toBe(1);
  });

  it("does not overflow the stack on 300,000 turns", () => {
    const one = withPrompt(1, 500);
    const many = new Array<TurnSummary>(300_000).fill(one);
    many[150_000] = withPrompt(2, 123_456);
    // the old expression, to show the limit is real on this runtime
    expect(() => Math.max(1, ...many.map((t) => t.usage.totalPromptTokens))).toThrow(RangeError);
    expect(maxPromptTokens(many)).toBe(123_456);
  });
});
