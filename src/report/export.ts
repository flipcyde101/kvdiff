/**
 * `kvdiff report --format md|html`: render a share report and write it to stdout or a file.
 * Publication is one algorithm, and the destination only ever appears in one atomic step
 * (round 7, A10 / 7A02; earlier C03 / C08 / B06 / B07):
 * 1. Write the whole report to a temporary file with a unique random name (`.kvdiff-<hex>.tmp`,
 *    B06/B07) in the destination directory and fsync it. A name collision is retried; a file of
 *    that name that this call did not create is never touched.
 * 2. Publish it:
 *    - --force: rename the temp file over the destination (atomic; a transient EPERM/EACCES/EBUSY
 *      from Windows antivirus or indexers is retried).
 *    - otherwise: hard-link the temp file to the destination (atomic and no-clobber: the link
 *      fails with EEXIST, `output_exists`, when anything is there).
 *    - when the location does not support hard links (EPERM, ENOTSUP, EXDEV, ... from the link:
 *      FAT32, exFAT, some network shares): refuse with `publish_unsupported` (or `output_exists`
 *      when something is at the path). Nothing is written. The user can pass --force (atomic
 *      rename, replacing a file at that path) or choose another --out.
 * 3. Cleanup removes only the temp file this call created (by its unique name), at most once and
 *    never after it was consumed by a rename. The destination is never created directly, written
 *    in place or removed, so no failure can leave a partly written report or touch a report that
 *    another export published at the path.
 * Why refuse without hard links: portable Node has no "rename unless the target exists"
 * (renameat2 RENAME_NOREPLACE is Linux-only and not exposed; Windows MoveFileEx without
 * REPLACE_EXISTING is not reachable from fs.rename, which always replaces). Checking for the
 * target and then renaming is a race that can clobber a report written in between, and creating
 * the destination exclusively and writing into it (the earlier fallback) is not atomic: a reader
 * could see half a report, and a failed write or a crash left one behind that kvdiff could not
 * safely remove.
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
  lstatSync,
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
  /** Inspect `path` itself (lstat), throwing when it cannot; default `lstatSync` (C08). */
  inspect?(path: string): void;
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
  inspect: (path) => {
    lstatSync(path);
  },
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

/** Inspection errors that mean nothing is at the path: it, or a directory on the way, is absent. */
const ABSENT = new Set(["ENOENT", "ENOTDIR"]);

/**
 * Whether anything (a file, a directory, a dangling link) is at `path` right now. C08: only a real
 * absence is "no"; any other inspection failure (EIO, EACCES, ...) is thrown, so it is reported as
 * the write_failed it is instead of a location without hard links.
 */
/** An existing folder at `path`; any other answer (absent, a file, unreadable) is left to the write. */
function isFolder(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

function pathTaken(io: ShareExportIo, path: string): boolean {
  try {
    // Called on its adapter: a stateful adapter's inspect may read `this` (Astra 10A01).
    if (io.inspect) io.inspect(path);
    else defaultShareExportIo.inspect!(path);
    return true;
  } catch (err) {
    const code = errnoOf(err);
    if (code !== undefined && ABSENT.has(code)) return false;
    throw err;
  }
}

/**
 * B01: the permission bits to give the report: those of the file it replaces, else 0600. R09: the
 * target itself is read (lstat), so a symlink there gives 0600 rather than its target's bits, and
 * only the permission bits are kept, never setuid, setgid or sticky. Exported for its tests.
 */
export function reportMode(target: string, force: boolean): number {
  if (!force) return NEW_REPORT_MODE;
  try {
    const st = lstatSync(target);
    return st.isFile() ? st.mode & 0o777 : NEW_REPORT_MODE;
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

  if (opts.outPath !== undefined && opts.outPath.trim() === "") {
    // Resolved, "" is the current directory itself (Neon U15): nothing is written.
    throw new ShareReportError("write_failed", "Could not write the report: the output path is empty. Nothing was written.", { path: opts.outPath, errno: null });
  }
  const target =
    opts.outPath !== undefined
      ? resolve(opts.cwd ?? process.cwd(), opts.outPath)
      : opts.format === "html"
        ? resolve(opts.cwd ?? process.cwd(), defaultShareFileName(report.session.id, "html"))
        : null;
  if (target === null) return { ...base, path: null };
  // Neon V14: a path that names a folder (a trailing separator, which resolving drops, or an existing
  // folder) is refused before anything is written, not published as a file beside or in place of it.
  const trailing = process.platform === "win32" ? /[\\/]$/ : /\/$/;
  if ((opts.outPath !== undefined && trailing.test(opts.outPath)) || isFolder(target)) {
    throw new ShareReportError("write_failed", `Could not write ${target}: --out names a folder, not a file. Nothing was written.`, {
      path: target,
      errno: "EISDIR",
    });
  }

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
        // A10 (round 7): no hard links here, so a new report cannot appear in one step that also
        // refuses to replace a file. Refuse before the destination is created; the check below
        // only chooses which refusal to report (the temp file is removed by the cleanup).
        if (pathTaken(io, target)) throw Object.assign(new Error(`${target} exists`), { code: "EEXIST" });
        throw new ShareReportError(
          "publish_unsupported",
          `Could not publish ${target}: this location does not support hard links (${code}), which kvdiff needs to write ` +
            `a new report in one step without replacing a file. Nothing was written. Pass --force to publish by ` +
            `rename instead (it replaces a file already at that path), or choose another --out location.`,
          { path: target, errno: code }
        );
      }
    }
  } catch (err) {
    if (err instanceof ShareReportError) throw err;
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
