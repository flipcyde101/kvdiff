import { describe, expect, it } from "vitest";
import { mergeSessions, sessionsNeedFollowUp } from "../ui/src/sessionTurns.js";

describe("M16: overlapping live updates trigger one authoritative follow-up refresh", () => {
  const s = (id: string, turnCount: number) => ({ id, turnCount });

  it("a session updated live and then deleted before the snapshot: merged back now, so refresh again", () => {
    const snapshot = [s("B", 2)];
    const live = [s("A", 5)]; // A was updated, then removed by another connection
    expect(mergeSessions(snapshot, live).map((x) => x.id)).toEqual(["A", "B"]);
    expect(sessionsNeedFollowUp(snapshot, live)).toBe(true);
    // The follow-up snapshot no longer lists A and saw no overlap: A is gone.
    expect(mergeSessions(snapshot, [])).toEqual(snapshot);
    expect(sessionsNeedFollowUp(snapshot, [])).toBe(false);
  });

  it("a reused session ID with fewer turns than the old live summary needs the follow-up too", () => {
    expect(mergeSessions([s("A", 1)], [s("A", 7)])[0].turnCount).toBe(7);
    expect(sessionsNeedFollowUp([s("A", 1)], [s("A", 7)])).toBe(true);
  });

  it("no overlap, or a live update the snapshot already reflects, needs no follow-up", () => {
    expect(sessionsNeedFollowUp([s("A", 3)], [])).toBe(false);
    expect(sessionsNeedFollowUp([s("A", 3)], [s("A", 3)])).toBe(false);
  });
});
