/**
 * `kvdiff report --format md|html`: render a redacted share report and write it to stdout or a
 * file. Never overwrites a file unless forced. Errors are ShareReportError with a stable code.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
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

export interface ShareExportOptions {
  format: ShareFormat;
  outPath?: string;
  force: boolean;
  includeExcerpts: boolean;
  version: string;
  /** Directory for the default HTML file name (default: process.cwd()). */
  cwd?: string;
}

/** What `--json` prints after a share export. */
export interface ShareExportReceipt {
  schemaVersion: typeof SHARE_EXPORT_SCHEMA_VERSION;
  format: ShareFormat;
  sessionId: string;
  /** Absolute path written, or null when Markdown went to stdout (then `content` holds it). */
  path: string | null;
  bytes: number;
  redacted: true;
  excerptsIncluded: boolean;
  content?: string;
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
    redacted: true as const,
    excerptsIncluded: opts.includeExcerpts,
    content,
  };

  const target =
    opts.outPath !== undefined
      ? resolve(opts.cwd ?? process.cwd(), opts.outPath)
      : opts.format === "html"
        ? resolve(opts.cwd ?? process.cwd(), defaultShareFileName(report.session.id, "html"))
        : null;
  if (target === null) return { ...base, path: null };

  try {
    // "wx" fails if the file exists, so a check-then-write race cannot overwrite it either.
    writeFileSync(target, content, { encoding: "utf8", flag: opts.force ? "w" : "wx" });
  } catch (err) {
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
