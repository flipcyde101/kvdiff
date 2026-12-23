import type { ShareExportIo } from "../../src/report/export.js";
import type { SessionSummary, TurnSummary } from "../../src/types.js";

/** The smallest report exportShareReport() accepts, and its options. */
const session = { id: "s", label: "s", command: null, healed: false, createdAtMs: Date.UTC(2026, 11, 18), turnCount: 0 } as unknown as SessionSummary;
export const report = { session, turns: [] as TurnSummary[] };
export const opts = (outPath: string, force: boolean, io?: ShareExportIo) => ({ format: "md" as const, outPath, force, includeExcerpts: false, version: "9.9.9", io });

/** A filesystem error with this code. */
export const errno = (code: string, what = "op") => Object.assign(new Error(`${code}: ${what}`), { code });

/** The error `f` fails with. */
export function caught(f: () => unknown): { code?: string; message: string; details?: Record<string, unknown> } {
  try {
    f();
  } catch (e) {
    return e as { code?: string; message: string; details?: Record<string, unknown> };
  }
  throw new Error("expected a failure");
}
