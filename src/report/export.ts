/**
 * `kvdiff report --format md|html`: render a share report and write it to stdout or a file.
 * The file is written whole to a temporary file next to the target first and only then published
 * (renamed over the target with --force, linked in exclusively without), so a failed write never
 * truncates an earlier report or leaves a partial file behind. Never overwrites unless forced.
 * Errors are ShareReportError with a stable code.
 */
import { copyFileSync, constants as fsConstants, linkSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import type { SessionSummary, TurnSummary } from "../types.js";
import {
  buildShareModel,
  defaultShareFileName,
  renderHtml,
  renderMarkdown,
  SHARE_EXPORT_SCHEMA_VERSION,
  ShareReportError,
  type ShareFormat,
} from "./share.js";

/** File operations the exporter uses; replaceable in tests to simulate a failed write. */
export interface ShareExportIo {
  writeFile(path: string, data: string): void;
}

const defaultIo: ShareExportIo = {
  writeFile: (path, data) => writeFileSync(path, data, { encoding: "utf8", flag: "wx", mode: 0o644 }),
};

export interface ShareExportOptions {
  format: ShareFormat;
  outPath?: string;
  force: boolean;
  includeExcerpts: boolean;
  version: string;
  /** Directory for the default HTML file name (default: process.cwd()). */
  cwd?: string;
  /** Test seam; see ShareExportIo. */
  io?: ShareExportIo;
}

/** What `--json` prints after a share export (schemaVersion 2). */
export interface ShareExportReceipt {
  schemaVersion: typeof SHARE_EXPORT_SCHEMA_VERSION;
  format: ShareFormat;
  sessionId: string;
  /** Absolute path written, or null when Markdown went to stdout (then `content` holds it). */
  path: string | null;
  bytes: number;
  /** False when the report holds raw prompt excerpts (--include-excerpts). */
  redacted: boolean;
  /** "raw": before/after prompt excerpts copied in, clipped but not scrubbed. "none": no excerpt. */
  excerpts: "none" | "raw";
  excerptsIncluded: boolean;
  /** Breaks that carry an excerpt. */
  excerptCount: number;
  content?: string;
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

/** Put the finished temporary file at `target`: replace it when forced, else only if absent. */
function publish(tmp: string, target: string, force: boolean): void {
  if (force) {
    renameSync(tmp, target);
    return;
  }
  try {
    // A hard link fails with EEXIST when the target exists, so no check-then-write race can overwrite it.
    linkSync(tmp, target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw err;
    // File systems without hard links: an exclusive copy keeps the same no-overwrite guarantee.
    copyFileSync(tmp, target, fsConstants.COPYFILE_EXCL);
  }
  removeQuietly(tmp);
}

export function exportShareReport(
  report: { session: SessionSummary; turns: TurnSummary[] },
  opts: ShareExportOptions
): ShareExportReceipt & { content: string } {
  const model = buildShareModel(report, { includeExcerpts: opts.includeExcerpts, version: opts.version });
  const content = opts.format === "html" ? renderHtml(model) : renderMarkdown(model);
  const bytes = Buffer.byteLength(content, "utf8");
  const base = {
    schemaVersion: SHARE_EXPORT_SCHEMA_VERSION,
    format: opts.format,
    sessionId: report.session.id,
    bytes,
    redacted: model.redacted,
    excerpts: model.excerpts,
    excerptsIncluded: opts.includeExcerpts,
    excerptCount: model.excerptCount,
    content,
  };

  const target =
    opts.outPath !== undefined
      ? resolve(opts.cwd ?? process.cwd(), opts.outPath)
      : opts.format === "html"
        ? resolve(opts.cwd ?? process.cwd(), defaultShareFileName(report.session.id, "html"))
        : null;
  if (target === null) return { ...base, path: null };

  const io = opts.io ?? defaultIo;
  const tmp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    io.writeFile(tmp, content);
    publish(tmp, target, opts.force);
  } catch (err) {
    removeQuietly(tmp);
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      throw new ShareReportError("output_exists", `${target} already exists. Pass --force to overwrite it, or choose another --out.`, {
        path: target,
      });
    }
    throw new ShareReportError("write_failed", `Could not write ${target}: ${(err as Error).message}`, {
      path: target,
      errno: code ?? null,
    });
  }
  return { ...base, path: target };
}
