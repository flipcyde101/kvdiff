/**
 * `kvdiff report --format md|html`: render a share report and write it to stdout or a file.
 * The file is written whole (and synced) to a temporary file next to the target first and only
 * then published: renamed over the target with --force, hard-linked in without it (a link fails
 * when the target exists, so nothing is ever overwritten unless forced). A failed write never
 * truncates an earlier report or leaves a partial file behind.
 * - Permissions (B01): a forced replacement keeps the replaced file's permission bits; a new
 *   report is created 0600 (owner read/write only), since it can hold raw prompt excerpts. On
 *   Windows the file inherits the directory's ACLs and no mode is applied.
 * - No hard links (A10: FAT32/exFAT, some SMB shares): a new report is written straight to the
 *   target with an exclusive create (it never replaces a file; EEXIST is `output_exists`), synced,
 *   and removed again if the write fails, so a retry starts clean. A reader can see that file
 *   while it is being written. `publish_unsupported` only when even the exclusive create fails.
 *   With --force the temp file is renamed over the target, retrying a transient EPERM/EACCES/EBUSY
 *   (Windows antivirus and indexers hold files briefly).
 * - Temporary files (B06, B07): a short random name (`.kvdiff-<hex>.tmp`) in the target
 *   directory; a name collision is retried, and only a file this call created is ever removed.
 * Errors are ShareReportError with a stable code.
 */
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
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

/** File operations the exporter uses; replaceable in tests to simulate failures. */
export interface ShareExportIo {
  /** Create `path` exclusively (EEXIST when anything is there) and return its descriptor. */
  createExclusive(path: string, mode: number): number;
  /** Write all of `data` to the descriptor. */
  write(fd: number, data: string): void;
  /** Hard-link `existing` to `path`; EEXIST when `path` exists. */
  link(existing: string, path: string): void;
  /** Rename `from` over `to` (replacing it). */
  rename(from: string, to: string): void;
  /** A fresh temporary basename (in the target directory). */
  tempName(): string;
}

export const defaultShareExportIo: ShareExportIo = {
  createExclusive: (path, mode) => openSync(path, "wx", mode),
  write: (fd, data) => {
    const buf = Buffer.from(data, "utf8");
    for (let off = 0; off < buf.length; ) off += writeSync(fd, buf, off, buf.length - off);
  },
  link: (existing, path) => linkSync(existing, path),
  rename: (from, to) => renameSync(from, to),
  tempName: () => `.kvdiff-${randomBytes(8).toString("hex")}.tmp`,
};

/** Mode of a new report: owner read/write only. */
const NEW_REPORT_MODE = 0o600;
const TEMP_NAME_ATTEMPTS = 5;
const isWindows = process.platform === "win32";
/** Rename attempts for a transient lock on the target (Windows), and the first wait between them. */
const RENAME_ATTEMPTS = 6;
const RENAME_RETRY_MS = 20;
const TRANSIENT_RENAME = new Set(["EPERM", "EACCES", "EBUSY"]);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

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

/** B01: the permission bits to give the report: those of the file it replaces, else 0600. */
function reportMode(target: string, force: boolean): number {
  if (!force) return NEW_REPORT_MODE;
  try {
    const st = statSync(target);
    return st.isFile() ? st.mode & 0o7777 : NEW_REPORT_MODE;
  } catch {
    return NEW_REPORT_MODE;
  }
}

/**
 * Create and fill a temporary file next to `target`. Returns its path; on failure removes only a
 * file this call created (B07) and rethrows. A name that is already taken is retried.
 */
function writeTemp(io: ShareExportIo, target: string, content: string, mode: number): string {
  let lastCollision: NodeJS.ErrnoException | null = null;
  for (let attempt = 0; attempt < TEMP_NAME_ATTEMPTS; attempt++) {
    const tmp = join(dirname(target), io.tempName());
    let fd: number;
    try {
      fd = io.createExclusive(tmp, mode);
    } catch (err) {
      // Someone else's file: never ours to remove. Try another name.
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        lastCollision = err as NodeJS.ErrnoException;
        continue;
      }
      throw err;
    }
    try {
      try {
        // The creation mode is narrowed by the umask; set the exact bits (POSIX only).
        if (!isWindows) fchmodSync(fd, mode);
        io.write(fd, content);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      removeQuietly(tmp);
      throw err;
    }
    return tmp;
  }
  // Every name collided: a temporary-file problem, not an existing report.
  throw Object.assign(new Error(`no free temporary file name next to the target (${lastCollision?.message ?? "EEXIST"})`), {
    code: "ETEMPNAME",
  });
}

/** Rename over the target, retrying a transient lock (as Node's own tooling does on Windows). */
function renameWithRetry(io: ShareExportIo, from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      io.rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= RENAME_ATTEMPTS || !code || !TRANSIENT_RENAME.has(code)) throw err;
      sleepSync(RENAME_RETRY_MS * attempt);
    }
  }
}

/**
 * A10 fallback without hard links: create `target` exclusively (never replacing a file), write,
 * sync and close it. EEXIST is rethrown (output_exists); a failed create is publish_unsupported;
 * a failed write removes only the file this call created.
 */
function writeTargetExclusive(io: ShareExportIo, target: string, content: string, linkCode: string | undefined): void {
  let fd: number;
  try {
    fd = io.createExclusive(target, NEW_REPORT_MODE);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw err;
    throw new ShareReportError(
      "publish_unsupported",
      `Could not create ${target}: this location supports neither hard links (${linkCode ?? "unknown"}) nor an exclusive create (${code ?? "unknown"}). ` +
        `Nothing was written. Choose another --out location.`,
      { path: target, errno: code ?? null }
    );
  }
  try {
    try {
      if (!isWindows) fchmodSync(fd, NEW_REPORT_MODE);
      io.write(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    removeQuietly(target); // ours: created exclusively above
    throw err;
  }
}

/** Put the finished temporary file at `target`: replace it when forced, else only if absent. */
function publish(io: ShareExportIo, tmp: string, target: string, force: boolean, content: string): void {
  if (force) {
    renameWithRetry(io, tmp, target);
    return;
  }
  try {
    // A hard link fails with EEXIST when the target exists, so no check-then-write race can overwrite it.
    io.link(tmp, target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw err;
    // No hard links here (EPERM, ENOTSUP, EXDEV, ...): the exclusive-create fallback.
    removeQuietly(tmp);
    writeTargetExclusive(io, target, content, code);
    return;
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

  const io = opts.io ?? defaultShareExportIo;
  try {
    const tmp = writeTemp(io, target, content, reportMode(target, opts.force));
    try {
      publish(io, tmp, target, opts.force, content);
    } catch (err) {
      // Ours, and not published (a successful rename or link leaves nothing at tmp to remove).
      removeQuietly(tmp);
      throw err;
    }
  } catch (err) {
    if (err instanceof ShareReportError) throw err;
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
