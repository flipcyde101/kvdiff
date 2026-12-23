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

/** The store at `path`, closed after the test if the test did not close it. */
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
