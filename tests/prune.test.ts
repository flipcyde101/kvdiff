import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { DAY, NOW, addTurn, bodyMap, seedMixedAges, snapshot } from "./helpers/prune-fixture.js";

describe("prune (H7)", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
  });

  function tempDb(): string {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-prune-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, "kvdiff.db");
  }

  describe("store: session deletion", () => {
    it("ages a session by its latest activity, not its creation time", () => {
      const dbPath = tempDb();
      seedMixedAges(dbPath);
      const store = new KvStore(dbPath);
      const res = store.pruneSessionsOlderThan(NOW - 30 * DAY);
      expect(res.sessionsDeleted).toBe(1);
      expect(res.turnsDeleted).toBe(3);
      expect(res.sessions.map((s) => s.sessionId)).toEqual(["old"]);
      expect(store.listSessions().map((s) => s.id).sort()).toEqual(["fresh", "revived"]);
      // Unaffected sessions keep every turn and body.
      expect(store.getSessionTurns("revived")).toHaveLength(3);
      expect(store.getSessionTurns("fresh")).toHaveLength(3);
      expect(Object.values(bodyMap(dbPath, "revived")).every(Boolean)).toBe(true);
      store.close();
    });

    it("dry run reports exactly what would be deleted and changes nothing", () => {
      const dbPath = tempDb();
      seedMixedAges(dbPath);
      const before = snapshot(dbPath);
      const store = new KvStore(dbPath);
      const preview = store.pruneSessionsOlderThan(NOW - 30 * DAY, { dryRun: true });
      store.close();
      expect(preview.dryRun).toBe(true);
      expect(preview.sessionsDeleted).toBe(1);
      expect(preview.turnsDeleted).toBe(3);
      expect(preview.sessions).toEqual([{ sessionId: "old", turnCount: 3, lastActivityMs: NOW - 60 * DAY + 3000 }]);
      expect(snapshot(dbPath)).toEqual(before);
    });

    it("deletes an empty session by its creation time", () => {
      const dbPath = tempDb();
      const store = new KvStore(dbPath);
      store.createSession({ id: "empty-old", label: "e", healed: false, createdAtMs: NOW - 40 * DAY });
      store.createSession({ id: "empty-new", label: "e", healed: false, createdAtMs: NOW });
      const res = store.pruneSessionsOlderThan(NOW - 30 * DAY);
      expect(res.sessions.map((s) => s.sessionId)).toEqual(["empty-old"]);
      expect(store.listSessions().map((s) => s.id)).toEqual(["empty-new"]);
      store.close();
    });
  });

  describe("store: body clearing", () => {
    it("applies the age filter: --keep 0 with a cutoff clears only bodies older than the cutoff", () => {
      const dbPath = tempDb();
      seedMixedAges(dbPath);
      const store = new KvStore(dbPath);
      const res = store.pruneBodies({ keepPerSession: 0, cutoffMs: NOW - 30 * DAY });
      store.close();
      expect(res.bodiesCleared).toBe(5);
      expect(bodyMap(dbPath, "old")).toEqual({ 1: false, 2: false, 3: false });
      expect(bodyMap(dbPath, "revived")).toEqual({ 1: false, 2: false, 3: true });
      expect(bodyMap(dbPath, "fresh")).toEqual({ 1: true, 2: true, 3: true });
    });

    it("ranks only turns that still have a body, so body-less turns never push real bodies out", () => {
      const dbPath = tempDb();
      const store = new KvStore(dbPath);
      store.createSession({ id: "mixed", label: "m", healed: false, createdAtMs: NOW });
      addTurn(store, "mixed", 1, NOW + 1);
      addTurn(store, "mixed", 2, NOW + 2);
      addTurn(store, "mixed", 3, NOW + 3);
      addTurn(store, "mixed", 4, NOW + 4, { storeBody: false });
      addTurn(store, "mixed", 5, NOW + 5, { storeBody: false });
      const res = store.pruneBodies({ keepPerSession: 2 });
      expect(res.bodiesCleared).toBe(1);
      expect(res.sessions).toEqual([{ sessionId: "mixed", turnIndexes: [1] }]);
      expect(bodyMap(dbPath, "mixed")).toEqual({ 1: false, 2: true, 3: true, 4: false, 5: false });
      store.close();
    });

    it("combines --keep and the cutoff: a body is cleared only if it is outside the latest N and older than the cutoff", () => {
      const dbPath = tempDb();
      seedMixedAges(dbPath);
      const store = new KvStore(dbPath);
      const res = store.pruneBodies({ keepPerSession: 1, cutoffMs: NOW - 30 * DAY });
      store.close();
      // old: latest body (turn 3) kept by --keep 1; revived: turn 3 is recent and also the latest.
      expect(bodyMap(dbPath, "old")).toEqual({ 1: false, 2: false, 3: true });
      expect(bodyMap(dbPath, "revived")).toEqual({ 1: false, 2: false, 3: true });
      expect(bodyMap(dbPath, "fresh")).toEqual({ 1: true, 2: true, 3: true });
      expect(res.bodiesCleared).toBe(4);
    });

    it("dry run lists the exact turns and leaves every row untouched", () => {
      const dbPath = tempDb();
      seedMixedAges(dbPath);
      const before = snapshot(dbPath);
      const store = new KvStore(dbPath);
      const preview = store.pruneBodies({ keepPerSession: 0, cutoffMs: NOW - 30 * DAY, dryRun: true });
      store.close();
      expect(preview.dryRun).toBe(true);
      expect(preview.bodiesCleared).toBe(5);
      expect(preview.sessions).toEqual([
        { sessionId: "old", turnIndexes: [1, 2, 3] },
        { sessionId: "revived", turnIndexes: [1, 2] },
      ]);
      expect(snapshot(dbPath)).toEqual(before);
    });

    it("keeps metadata, usage and diagnoses of turns whose bodies are cleared", () => {
      const dbPath = tempDb();
      seedMixedAges(dbPath);
      const store = new KvStore(dbPath);
      const beforeSummaries = store.getSessionTurnSummaries("old");
      store.pruneBodies({ keepPerSession: 0 });
      const after = store.getSessionTurnSummaries("old");
      // Only the body status changes, so a later diagnosis knows why the body is gone.
      expect(after.map((t) => t.bodyStatus)).toEqual(["pruned", "pruned", "pruned"]);
      expect(after.map(({ bodyStatus: _b, ...rest }) => rest)).toEqual(
        beforeSummaries.map(({ bodyStatus: _b, ...rest }) => rest)
      );
      expect(store.listSessions()).toHaveLength(3);
      store.close();
    });
  });
});
