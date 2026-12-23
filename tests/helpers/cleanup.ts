import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { KvStore } from "../../src/store.js";

export type Cleanups = Array<() => Promise<void> | void>;

/** Steps to undo after each test of the calling file (or describe block), newest first. */
export function useCleanups(): Cleanups {
  const cleanups: Cleanups = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });
  return cleanups;
}

/** A new empty folder, removed after the test. */
export function tempDir(cleanups: Cleanups, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `kvdiff-${name}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An in-memory store, closed after the test. The test fails if closing it does. */
export function memoryStore(cleanups: Cleanups): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  return store;
}

/** The store at `path`, for a test that may close it itself: a close that fails afterwards is ignored. */
export function openStore(cleanups: Cleanups, path: string): KvStore {
  const store = new KvStore(path);
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      /* closed */
    }
  });
  return store;
}
