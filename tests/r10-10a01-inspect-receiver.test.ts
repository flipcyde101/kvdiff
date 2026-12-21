import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultShareExportIo, exportShareReport, type ShareExportIo } from "../src/report/export.js";
import type { SessionSummary, TurnSummary } from "../src/types.js";

/**
 * Astra 10A01: the destination is inspected through the adapter's own method, called on the
 * adapter, so a stateful adapter (a class whose inspect reads `this`) classifies an existing
 * destination, a missing one and an inspection error as it intends.
 */

const session = { id: "s", label: "s", command: null, healed: false, createdAtMs: Date.UTC(2026, 11, 18), turnCount: 0 } as unknown as SessionSummary;
const report = { session, turns: [] as TurnSummary[] };
const errno = (code: string) => Object.assign(new Error(`${code}: op`), { code });
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

class MemoryAdapter {
  constructor(private readonly taken: Set<string>, private readonly failWith?: string) {}
  inspect(path: string): void {
    if (this.failWith) throw errno(this.failWith);
    if (!this.taken.has(path)) throw errno("ENOENT");
  }
}

function adapter(taken: Set<string>, failWith?: string): ShareExportIo {
  const mem = new MemoryAdapter(taken, failWith);
  const io = Object.create(mem) as ShareExportIo & MemoryAdapter;
  for (const [k, v] of Object.entries(defaultShareExportIo)) if (k !== "inspect") (io as unknown as Record<string, unknown>)[k] = v;
  (io as unknown as Record<string, unknown>).link = () => {
    throw errno("ENOTSUP");
  };
  return io;
}

function code(out: string, io: ShareExportIo): string | undefined {
  try {
    exportShareReport(report, { format: "md", outPath: out, force: false, includeExcerpts: false, version: "9.9.9", io });
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return "written";
}

describe("10A01: inspect keeps its adapter", () => {
  it("existing, missing, and an inspection error", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-10a01-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const out = join(dir, "r.md");
    expect(code(out, adapter(new Set([out])))).toBe("output_exists");
    expect(code(out, adapter(new Set()))).toBe("publish_unsupported");
    expect(code(out, adapter(new Set(), "EIO"))).toBe("write_failed");
  });
});
