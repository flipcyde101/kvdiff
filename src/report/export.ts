/**
 * `kvdiff report --format md|html`: render a share report and write it to stdout or a file.
 * Publication is one algorithm (round 6, A10 / C03 / C08 / 6A08 / 6A09):
 * 1. Write the whole report to a temporary file with a unique random name (`.kvdiff-<hex>.tmp`,
 *    B06/B07) in the destination directory and fsync it. A name collision is retried; a file of
 *    that name that this call did not create is never touched.
 * 2. Publish it:
 *    - --force: rename the temp file over the destination (atomic; a transient EPERM/EACCES/EBUSY
 *      from Windows antivirus or indexers is retried).
 *    - otherwise: hard-link the temp file to the destination (atomic and no-clobber: the link
 *      fails with EEXIST, `output_exists`, when anything is there).
 *    - only when the location does not support hard links (EPERM, ENOTSUP, EXDEV, ... from the
 *      link: FAT32, exFAT, some network shares): remove the temp file first (so the disk never
 *      needs room for two copies), then create the destination exclusively (never replacing a
 *      file) and write and fsync the report into it. This fallback is NOT atomic: a reader can
 *      see a partly written file, and a failed write or a crash can leave one behind. A failed
 *      write is `write_failed` with `partialOutput: true` and says so; the partial file is left
 *      for the user to remove, because kvdiff cannot prove the path still names its own file (a
 *      concurrent export may have replaced it). `publish_unsupported` only when the exclusive
 *      create is unsupported too.
 * 3. Cleanup removes only the temp file this call created (by its unique name), at most once and
 *    never after it was consumed by a rename. The destination is never removed.
 * Why no atomic no-clobber publication without hard links: portable Node has no "rename unless
 * the target exists" (renameat2 RENAME_NOREPLACE is Linux-only and not exposed; Windows MoveFileEx
 * without REPLACE_EXISTING is not reachable from fs.rename, which always replaces). Checking for
 * the target and then renaming is a race that can clobber a report written in between, so where
 * links are missing the exclusive create is the only no-clobber choice, at the cost of atomicity.
 * Errors are ShareReportError with a stable code: `output_exists`, `publish_unsupported`, or
 * `write_failed` with the underlying `errno` for every ordinary filesystem failure (a name too
 * long, no space, permission denied, I/O error, ...).
 * Permissions (B01, C07): on POSIX a new report is 0600 (owner read/write only, it can hold raw
 * prompt excerpts) and --force keeps the replaced file's permission bits. Windows ignores POSIX
 * modes: the report gets the folder's inherited ACLs, a forced replacement included (the replaced
 * file's own ACL is not carried over).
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

const errnoOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | null)?.code;

/** Link errors that mean "no hard links at this location" (Windows maps ERROR_INVALID_FUNCTION to EISDIR). */
const LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK", ...(isWindows ? ["EISDIR"] : [])]);
/** Create errors that mean "no exclusive create at this location". */
const CREATE_UNSUPPORTED = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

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

/** Write all of `content` to `fd` with the exact mode (POSIX only) and sync it; always closes `fd`. */
function fillAndClose(io: ShareExportIo, fd: number, content: string, mode: number): void {
  try {
    // The creation mode is narrowed by the umask; set the exact bits. Windows ignores POSIX modes.
    if (!isWindows) fchmodSync(fd, mode);
    io.write(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Create and fill a temporary file next to `target`. Returns its path; on failure removes only the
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
      if (errnoOf(err) === "EEXIST") {
        lastCollision = err as NodeJS.ErrnoException;
        continue;
      }
      throw err;
    }
    try {
      fillAndClose(io, fd, content, mode);
    } catch (err) {
      removeQuietly(tmp); // created exclusively above: ours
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
      const code = errnoOf(err);
      if (attempt >= RENAME_ATTEMPTS || !code || !TRANSIENT_RENAME.has(code)) throw err;
      sleepSync(RENAME_RETRY_MS * attempt);
    }
  }
}

/** A failed direct write into the destination: it may now hold a partial report (6A09). */
class PartialOutputError extends Error {
  constructor(readonly cause: unknown) {
    super((cause as Error).message);
  }
}

/**
 * A10 fallback where hard links are unsupported: create `target` exclusively (never replacing a
 * file), then write and sync the report into it. Not atomic (see the file comment). A failed
 * write leaves the destination as it is (C03: it is never removed) and is reported as partial.
 */
function writeTargetExclusive(io: ShareExportIo, target: string, content: string, linkCode: string): void {
  let fd: number;
  try {
    fd = io.createExclusive(target, NEW_REPORT_MODE);
  } catch (err) {
    const code = errnoOf(err);
    if (code === undefined || !CREATE_UNSUPPORTED.has(code)) throw err; // EEXIST and ordinary errors
    throw new ShareReportError(
      "publish_unsupported",
      `Could not create ${target}: this location supports neither hard links (${linkCode}) nor an exclusive create (${code}). ` +
        `Nothing was written. Choose another --out location.`,
      { path: target, errno: code }
    );
  }
  try {
    fillAndClose(io, fd, content, NEW_REPORT_MODE);
  } catch (err) {
    throw new PartialOutputError(err);
  }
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
  // The temp file this call owns until it is published by rename (then the name is no longer ours).
  let tmp: string | null = null;
  try {
    tmp = writeTemp(io, target, content, reportMode(target, opts.force));
    if (opts.force) {
      renameWithRetry(io, tmp, target);
      tmp = null; // consumed by the rename: the name is no longer ours
    } else {
      try {
        io.link(tmp, target);
      } catch (err) {
        const code = errnoOf(err);
        // EEXIST is output_exists; an ordinary error (C08: a name too long, no space, ...) is write_failed.
        if (code === undefined || !LINK_UNSUPPORTED.has(code)) throw err;
        // 6A08: one copy on disk at a time. Only our own uniquely named temp file is removed.
        removeQuietly(tmp);
        tmp = null;
        writeTargetExclusive(io, target, content, code);
      }
    }
  } catch (err) {
    if (err instanceof ShareReportError) throw err;
    if (err instanceof PartialOutputError) {
      throw new ShareReportError(
        "write_failed",
        `Could not write ${target}: ${err.message}. A partly written ${target} may remain; kvdiff never removes ` +
          `the destination, so check it and delete it before retrying.`,
        { path: target, errno: errnoOf(err.cause) ?? null, partialOutput: true }
      );
    }
    const code = errnoOf(err);
    if (code === "EEXIST") {
      throw new ShareReportError("output_exists", `${target} already exists. Pass --force to overwrite it, or choose another --out.`, {
        path: target,
      });
    }
    throw new ShareReportError("write_failed", `Could not write ${target}: ${(err as Error).message}`, {
      path: target,
      errno: code ?? null,
    });
  } finally {
    if (tmp !== null) removeQuietly(tmp);
  }
  return { ...base, path: target };
}
