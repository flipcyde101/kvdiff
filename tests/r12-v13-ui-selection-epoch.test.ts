import { describe, expect, it } from "vitest";
import type { TurnSummary } from "../ui/src/api.js";
import { applySelectedSessionView } from "../ui/src/sessionsRefresh.js";
import { createTurnsLoader, loadSelection, type SessionTurnsView } from "../ui/src/sessionTurns.js";

/*
 * Neon V13 (U11 residual): a pre-restart turns load resolves, clears its in-flight marker and
 * returns its view; in the same event-loop turn a refresh answered with HTTP 401 cancels the turns
 * (now a no-op) and raises the sign-in notice; then the selection's continuation applied the view
 * and cleared the notice. The selection now checks the loader's epoch after it resumes.
 */

function harness(onReady: (cancel: () => void) => void) {
  let auth: boolean | null = null;
  const selected: string[] = [];
  let fired = false;
  const loader = createTurnsLoader(
    async () => [{ id: 7 } as unknown as TurnSummary],
    (view: SessionTurnsView) => {
      if (view.status === "ready" && !fired) {
        fired = true;
        onReady(() => {
          // What signInNeeded() does: cancel the turns, raise the notice.
          loader.cancel();
          auth = true;
        });
      }
    }
  );
  const target = {
    setAuthNeeded: (b: boolean) => void (auth = b),
    setErrorMsg: () => {},
    selectWorst: (t: TurnSummary[]) => void selected.push(...t.map((x) => String(x.id))),
    reconcile: { cancel: () => {} },
    abortRefresh: () => {},
  };
  return { loader, target, auth: () => auth, selected };
}

describe("V13: a 401 between a load resolving and the selection resuming", () => {
  it("the selection does not clear the sign-in notice or show the pre-restart turns", async () => {
    const h = harness((signInNeeded) => signInNeeded());
    applySelectedSessionView(await loadSelection(h.loader, "S2"), h.target);
    expect(h.auth()).toBe(true);
    expect(h.selected).toEqual([]);
  });

  it("control: without the 401 the turns are shown and the notice is cleared", async () => {
    const h = harness(() => {});
    applySelectedSessionView(await loadSelection(h.loader, "S2"), h.target);
    expect(h.auth()).toBe(false);
    expect(h.selected).toEqual(["7"]);
  });

  // The path App.tsx used before: load()'s own answer carries no sign of the cancel that followed.
  it("reproduction: applying load()'s view directly clears the notice", async () => {
    const h = harness((signInNeeded) => signInNeeded());
    applySelectedSessionView(await h.loader.load("S2"), h.target);
    expect(h.auth()).toBe(false);
    expect(h.selected).toEqual(["7"]);
  });
});
