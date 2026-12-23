import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { estimateCost, PRICING_AS_OF } from "../pricing.js";
import { COST_UNCERTAIN_LABEL } from "../report/measure-labels.js";
import { compareCodeUnits } from "../strings.js";
import type { CostUncertaintyReason, TokenUsage } from "../types.js";
import { effectivePromptTokens } from "../usage.js";

export type LogSourceKind = "claude" | "codex";

interface NormalizedLogRow {
  timestampMs: number;
  model: string;
  streamKey: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Undefined when the log line carries no 5m bucket (as opposed to a reported 0). */
  cacheWrite5mTokens?: number;
  /** Undefined when the log line carries no 1h bucket. */
  cacheWrite1hTokens?: number;
  outputTokens: number;
  totalPromptTokens: number;
  /** The record has no cache-write count (Codex): writes are billed inside input, any premium is unreported. */
  cacheWriteImplied?: boolean;
  /** Order in which the request was first seen in its source (breaks timestamp ties, R05). */
  ordinal: number;
  /** Copies of this request named different models: the model stays unknown whatever arrives later (F02). */
  modelConflict?: boolean;
  /**
   * The TTL buckets were put together from different copies and account for more writes than the
   * write count, and no single copy has reported that split yet (T02). Decided once every copy is
   * read (settleCopies): such a request is unmeasured unless a copy reported the whole split.
   */
  splitUnwitnessed?: boolean;
}

export interface LogAuditCauseSummary {
  events: number;
  /** Previously cached prefix tokens that were not read back: max(0, min(prev, curr) - cacheReads). */
  lostTokens: number;
  /** Dollars over this cause's priced events; null when none of them has a verified price. */
  estimatedWastedUsd: number | null;
  /** Events of this cause on a model without a verified price (their tokens are still counted). */
  unpricedEvents: number;
}

export interface LogAuditLossExample {
  /** Prefix tokens the previous request had cached that this one did not read. */
  lostPrefixTokens: number;
  /** All uncached prompt tokens of this request, including content new since the previous one. */
  uncachedTokens: number;
  idleSeconds: number;
  fromModel: string;
  toModel: string;
  prevPromptTokens: number;
  promptTokens: number;
  cachedReadTokens: number;
  cause: string;
}

export interface LogAuditSourceReport {
  source: LogSourceKind;
  filesScanned: number;
  requests: number;
  streams: number;
  totalPromptTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Cache-write tokens billed at the 5m rate after reconciling the TTL split with the total. */
  cacheWrite5mTokens: number;
  /** Cache-write tokens billed at the 1h rate after reconciling the TTL split with the total. */
  cacheWrite1hTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  /** cacheReadTokens / totalPromptTokens; null when no measured request has a prompt. */
  weightedCacheHitRate: number | null;
  /**
   * Usage records missing a cache counter (Claude: cache_read_input_tokens or
   * cache_creation_input_tokens; Codex: cached_input_tokens). Their hit rate and losses cannot be
   * measured, so they are left out of every total above and below (never read as 0).
   */
  unmeasuredRequests: number;
  /**
   * Known input spend over the priced requests (null when none is priced). With unpriced requests
   * this is a partial figure: read it with pricedRequests, unpricedRequests and priceCoverage.
   */
  estimatedInputCostUsd: number | null;
  estimatedCacheReadCostUsd: number | null;
  estimatedCacheWriteCostUsd: number | null;
  estimatedUncachedInputCostUsd: number | null;
  /** Requests whose cost rests on an assumption (see costUncertainReasons). */
  costUncertainRequests: number;
  /**
   * Those requests per assumption (see CostUncertaintyReason); a request resting on two is counted
   * under both. Empty when costUncertainRequests is 0.
   */
  costUncertainReasons: Partial<Record<CostUncertaintyReason, number>>;
  /** Requests with a verified price; only these are in the dollar estimates. */
  pricedRequests: number;
  /** Requests with no verified price; they are left out of the dollar estimates (not counted as $0). */
  unpricedRequests: number;
  /** pricedRequests / requests; null when the source has no requests. */
  priceCoverage: number | null;
  /** Distinct models without a verified price ("(unknown)" when the log names no model). */
  unpricedModels: string[];
  followupsChecked: number;
  lostEvents: number;
  /** Sum of lost prefix tokens: max(0, min(previousPrompt, currentPrompt) - cacheReads) per loss. */
  lostTokens: number;
  /** Total uncached prompt tokens on the loss events, new content included (reported separately). */
  lostEventUncachedInputTokens: number;
  /** Dollars over the priced loss events; null when there are loss events and none is priced. */
  estimatedWastedUsd: number | null;
  /** Loss events on a model without a verified price. */
  unpricedLossEvents: number;
  byCause: Record<string, LogAuditCauseSummary>;
  worstLosses: LogAuditLossExample[];
}

/**
 * Version 2: lostTokens counts only the previously cached prefix; adds scan, unpriced and uncertainty fields.
 * Version 3: unknown prices are null, never $0. The estimated*CostUsd fields are null when no request is
 * priced; adds pricedRequests, priceCoverage and unpricedLossEvents; estimatedWastedUsd (also per cause,
 * with unpricedEvents) is null when every loss event is unpriced.
 * Version 4: records missing a cache counter are unmeasured (unmeasuredRequests), not 0;
 * weightedCacheHitRate is null without a measured prompt; a loss where either request's model is
 * unknown has cause UNKNOWN_MODEL (never MODEL_CHANGED or RAPID_SAME_MODEL_MISS); an unusable Codex
 * turn_context clears the model; unreadable default locations count as skipped.
 */
export const LOG_AUDIT_SCHEMA_VERSION = 4 as const;

export interface LogAuditScanSummary {
  /** JSONL files found under the scanned paths. */
  filesFound: number;
  /** Files read successfully. */
  filesRead: number;
  /** Files or directories that could not be read. */
  filesSkipped: number;
  /** Up to 50 skipped paths with the filesystem error code (e.g. EACCES). */
  skippedFiles: Array<{ path: string; code: string }>;
  /** Usage-looking lines that were not valid JSON. */
  malformedLines: number;
}

export interface LogAuditReport {
  schemaVersion: typeof LOG_AUDIT_SCHEMA_VERSION;
  generatedAt: string;
  scan: LogAuditScanSummary;
  sources: LogAuditSourceReport[];
}

export type LogAuditErrorCode = "AUDIT_PATH_NOT_FOUND" | "AUDIT_PATH_UNREADABLE";

/** Raised when a path the caller named explicitly is missing or unreadable. */
export class LogAuditError extends Error {
  readonly code: LogAuditErrorCode;
  readonly path: string;
  constructor(code: LogAuditErrorCode, path: string, detail?: string) {
    super(
      code === "AUDIT_PATH_NOT_FOUND"
        ? `Log path not found: ${path}`
        : `Log path could not be read: ${path}${detail ? ` (${detail})` : ""}`
    );
    this.name = "LogAuditError";
    this.code = code;
    this.path = path;
  }

  toJSON(): { code: LogAuditErrorCode; message: string; path: string } {
    return { code: this.code, message: this.message, path: this.path };
  }
}

const MAX_SKIPPED_LISTED = 50;

interface LogFile {
  path: string;
  text: string;
}

interface ScanState extends LogAuditScanSummary {
  malformedKeys: Set<string>;
}

function newScanState(): ScanState {
  return { filesFound: 0, filesRead: 0, filesSkipped: 0, skippedFiles: [], malformedLines: 0, malformedKeys: new Set() };
}

function errCode(err: unknown): string {
  return (err as NodeJS.ErrnoException)?.code ?? "UNKNOWN";
}

function recordSkip(scan: ScanState, path: string, err: unknown): void {
  scan.filesSkipped++;
  if (scan.skippedFiles.length < MAX_SKIPPED_LISTED) scan.skippedFiles.push({ path, code: errCode(err) });
}

/**
 * Collect JSONL files under `root`. An explicit root must exist and be readable; anything that
 * fails below it is counted as skipped. An explicit file is read whatever its extension.
 */
function collectJsonlFiles(root: string, out: string[], scan: ScanState, explicit: boolean): void {
  let st;
  try {
    st = statSync(root);
  } catch (err) {
    const absent = errCode(err) === "ENOENT" || errCode(err) === "ENOTDIR";
    if (!explicit) {
      // A default location that is simply absent is fine; one that exists but cannot be read is not.
      if (!absent) recordSkip(scan, root, err);
      return;
    }
    if (absent) throw new LogAuditError("AUDIT_PATH_NOT_FOUND", root);
    throw new LogAuditError("AUDIT_PATH_UNREADABLE", root, errCode(err));
  }
  if (st.isFile()) {
    out.push(root);
    return;
  }
  if (!st.isDirectory()) {
    if (explicit) throw new LogAuditError("AUDIT_PATH_UNREADABLE", root, "not a file or directory");
    return;
  }
  const walk = (dir: string, isRoot: boolean): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (isRoot && explicit) throw new LogAuditError("AUDIT_PATH_UNREADABLE", dir, errCode(err));
      recordSkip(scan, dir, err);
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, false);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
        out.push(full);
      }
    }
  };
  walk(root, true);
}

/**
 * Read and parse collected files one at a time: each file's text is handed to every parser and
 * released before the next file is read, so only normalized rows are retained. `explicitFile` (a
 * file the caller named) must be readable. Returns the number of files read.
 */
function forEachLogFile(
  paths: string[],
  scan: ScanState,
  explicitFile: string | undefined,
  parsers: Array<(file: LogFile) => void>
): number {
  let read = 0;
  for (const path of paths) {
    scan.filesFound++;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (err) {
      if (path === explicitFile) throw new LogAuditError("AUDIT_PATH_UNREADABLE", path, errCode(err));
      recordSkip(scan, path, err);
      continue;
    }
    scan.filesRead++;
    read++;
    for (const parse of parsers) parse({ path, text });
  }
  return read;
}

function noteMalformed(scan: ScanState, file: string, lineNo: number): void {
  const key = `${file}:${lineNo}`;
  if (scan.malformedKeys.has(key)) return;
  scan.malformedKeys.add(key);
  scan.malformedLines++;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function optNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Prompt counters a copy that could not be measured still reported. On Claude only positive values
 * count (promptEvidence): a zero in such a copy is a placeholder. Codex writes every counter, so its
 * zeros are counts and are kept (Astra B10-04, Neon U12). They are checked against the request's
 * other copies before its output is taken from this one (T03).
 */
interface PromptEvidence {
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Claude: the TTL buckets a sparse copy reported (eighth review, T03). */
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  /** Codex: the whole prompt (its input_tokens holds reads and writes too). */
  totalPromptTokens?: number;
}
const EVIDENCE_KEYS = ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "cacheWrite5mTokens", "cacheWrite1hTokens", "totalPromptTokens"] as const;

function promptEvidence(counters: PromptEvidence): PromptEvidence | undefined {
  const out: PromptEvidence = {};
  for (const k of EVIDENCE_KEYS) {
    const v = counters[k];
    if (v !== undefined && v > 0) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Two copies of one request cannot describe one measurement: they name different values for the
 * same prompt counter, or their counters together break a relation neither breaks alone (Astra T03,
 * Neon S10). A measured copy without a write count of its own (cacheWriteImplied) reports no writes.
 * Codex: reads from one copy and writes from another must fit the whole prompt.
 *
 * Claude TTL buckets that no single copy reported together (5m from one, 1h from another) are not
 * judged here: whether they may exceed the write count depends on every copy, since a measured copy
 * reporting the whole split is its witness (N05), so settleCopies() decides it once all are read
 * (Neon U03). Judged pair by pair, a third copy arriving after the pair could not undo it.
 */
function evidenceConflicts(
  a: (PromptEvidence & { cacheWriteImplied?: boolean }) | undefined,
  b: (PromptEvidence & { cacheWriteImplied?: boolean }) | undefined
): boolean {
  if (a === undefined || b === undefined) return false;
  const writesOf = (e: PromptEvidence & { cacheWriteImplied?: boolean }) => (e.cacheWriteImplied === true ? undefined : e.cacheWriteTokens);
  const wa = writesOf(a);
  const wb = writesOf(b);
  if (wa !== undefined && wb !== undefined && wa !== wb) return true;
  if (EVIDENCE_KEYS.some((k) => k !== "cacheWriteTokens" && a[k] !== undefined && b[k] !== undefined && a[k] !== b[k])) return true;
  const writes = wa ?? wb;
  const reads = a.cacheReadTokens ?? b.cacheReadTokens;
  const prompt = a.totalPromptTokens ?? b.totalPromptTokens;
  return writes !== undefined && reads !== undefined && prompt !== undefined && reads + writes > prompt;
}

/**
 * A counter a log reported below zero or not finite (JSON's 1e309 parses as Infinity): no count, and
 * no measurement of the request (R14, Neon T06). Checked on the raw values, before optNum() turns a
 * non-finite one into a missing counter.
 */
function invalidCounter(...values: unknown[]): boolean {
  return values.some((v) => typeof v === "number" && (!Number.isFinite(v) || v < 0));
}

/** Where a request without enough cache counters sat in its stream (it bounds the comparisons around it). */
interface UnmeasuredMarker {
  timestampMs: number;
  streamKey: string;
  /** The model the request was made with, as far as its first copy says ("" when unknown, D04). */
  model: string;
  ordinal: number;
  /** See NormalizedLogRow.modelConflict. */
  modelConflict?: boolean;
  /** Measured copies of this request contradicted each other: it stays unmeasured (F03). */
  contradictory?: boolean;
  /**
   * The largest output count any copy reported. Kept so a measured copy, in either order, gets the
   * final output; it is never reported for an unmeasured request on its own (F03).
   */
  outputTokens?: number;
  /** What the request's unmeasured copies reported about its prompt (see PromptEvidence). */
  reported?: PromptEvidence;
}

/**
 * Rows parsed so far for one source, plus records that could not be measured. A request is in at
 * most one of the two maps: a measured record replaces an unmeasured copy of the same request in
 * either arrival order, and an unmeasured copy never displaces a measured one (R12).
 */
interface SourceRows {
  rows: Map<string, NormalizedLogRow>;
  unmeasured: Map<string, UnmeasuredMarker>;
  /**
   * What each unmeasured copy of a request reported, one entry per copy, kept whatever arrives
   * later (Neon T03): a measured copy must not erase evidence a later copy is checked against.
   * Settled once every copy is read (settleCopies).
   */
  evidence: Map<string, PromptEvidence[]>;
  /** Next first-seen ordinal. */
  seen: number;
}

function newSourceRows(): SourceRows {
  return { rows: new Map(), unmeasured: new Map(), evidence: new Map(), seen: 0 };
}

function keepEvidence(out: SourceRows, key: string, reported: PromptEvidence | undefined): void {
  if (reported === undefined) return;
  const list = out.evidence.get(key);
  if (list) list.push(reported);
  else out.evidence.set(key, [reported]);
}

/**
 * The model of a request after one more copy (D04, F02): a model taken from the surrounding context
 * (Codex turn_context) never overrides the first copy's; two copies naming different models leave
 * it unknown, and once they have, no later copy (richer, poorer or agreeing with one side) brings a
 * model back.
 */
function mergeModel(
  first: { model: string; modelConflict?: boolean } | undefined,
  incoming: string,
  modelFromContext: boolean
): { model: string; conflict: boolean } {
  if (!first) return { model: incoming, conflict: false };
  if (first.modelConflict) return { model: "", conflict: true };
  if (modelFromContext) return { model: first.model, conflict: false };
  if (first.model && incoming && first.model !== incoming) return { model: "", conflict: true };
  return { model: first.model || incoming, conflict: false };
}

/**
 * Two measured copies of one request, reconciled counter by counter (F03): the prompt counters must
 * agree (null when they contradict each other; a copy without a write count holds its writes in the
 * input, so the uncached remainder is what is compared, N10), an explicit write count beats a missing one, each
 * TTL bucket is taken from whichever copy reported it, and output is the larger (final) count.
 * Buckets merged from different copies may not account for more writes than the write count unless
 * one copy reported that whole split on its own: otherwise the split was measured by no copy (S01).
 * A later copy can still be that witness, so the row is only flagged here (splitUnwitnessed) and
 * the question is settled once every copy is read, whatever order they came in (T02).
 */
function reconcileCopies(a: NormalizedLogRow, b: Omit<NormalizedLogRow, "ordinal">): Omit<NormalizedLogRow, "ordinal"> | null {
  const uncached = (x: { inputTokens: number; cacheWriteTokens: number }) => x.inputTokens + x.cacheWriteTokens;
  if (uncached(a) !== uncached(b) || a.cacheReadTokens !== b.cacheReadTokens) return null;
  if (!a.cacheWriteImplied && !b.cacheWriteImplied && a.cacheWriteTokens !== b.cacheWriteTokens) return null;
  const bucket = (x: number | undefined, y: number | undefined): number | undefined | null =>
    x !== undefined && y !== undefined && x !== y ? null : (x ?? y);
  const w5 = bucket(a.cacheWrite5mTokens, b.cacheWrite5mTokens);
  const w1 = bucket(a.cacheWrite1hTokens, b.cacheWrite1hTokens);
  if (w5 === null || w1 === null) return null;
  const explicit = !a.cacheWriteImplied ? a : b;
  const write = explicit.cacheWriteTokens;
  const splitOf = (x: { cacheWrite5mTokens?: number; cacheWrite1hTokens?: number }) => (x.cacheWrite5mTokens ?? 0) + (x.cacheWrite1hTokens ?? 0);
  const split = (w5 ?? 0) + (w1 ?? 0);
  // The buckets agree copy by copy, so a copy whose own split equals the merged one reported all of it.
  const witnessed = split <= write || splitOf(b) === split || (splitOf(a) === split && !a.splitUnwitnessed);
  const { cacheWriteImplied: _a, ordinal: _o, splitUnwitnessed: _s, ...rest } = a;
  return {
    ...rest,
    inputTokens: explicit.inputTokens,
    cacheWriteTokens: write,
    cacheWrite5mTokens: w5,
    cacheWrite1hTokens: w1,
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    totalPromptTokens: Math.max(a.totalPromptTokens, b.totalPromptTokens, split > write ? explicit.inputTokens + a.cacheReadTokens + split : 0),
    ...(a.cacheWriteImplied && b.cacheWriteImplied ? { cacheWriteImplied: true } : {}),
    ...(witnessed ? {} : { splitUnwitnessed: true }),
  };
}

/**
 * Once every copy is read, so the outcome is the same in every arrival order (T02, Neon T03): a
 * measured request is unmeasured when its merged TTL split was reported in full by no copy (S01),
 * when any two of its unmeasured copies contradict each other or the measured counters, alone or
 * together, or when TTL buckets only its unmeasured copies reported account for more writes than
 * the measured write count: a measured copy that reports the whole split itself is its only
 * witness (N05), a sparse copy never is.
 */
function settleCopies(out: SourceRows): void {
  for (const [key, row] of [...out.rows]) {
    if (row.splitUnwitnessed || copiesConflict(row, out.evidence.get(key) ?? [])) markContradictory(out, key, row);
  }
}

function copiesConflict(row: NormalizedLogRow, evidence: readonly PromptEvidence[]): boolean {
  if (evidence.length === 0) return false;
  // One pass (Astra B11-02): copies read so far agree counter by counter, so each counter of their
  // union is every one of those copies' value, and checking a copy against the union checks it
  // against each of them; a relation the union breaks is checked once below.
  const union: PromptEvidence = {};
  for (const e of evidence) {
    if (evidenceConflicts(e, row) || evidenceConflicts(e, union)) return true;
    Object.assign(union, e);
  }
  if (evidenceConflicts(union, row)) return true;
  if (row.cacheWriteImplied) return false;
  const w5 = row.cacheWrite5mTokens ?? union.cacheWrite5mTokens;
  const w1 = row.cacheWrite1hTokens ?? union.cacheWrite1hTokens;
  const split = (w5 ?? 0) + (w1 ?? 0);
  const ownSplit = (row.cacheWrite5mTokens ?? 0) + (row.cacheWrite1hTokens ?? 0);
  return split > row.cacheWriteTokens && ownSplit !== split;
}

/** Make a measured request unmeasured for good: its copies contradict each other. */
function markContradictory(out: SourceRows, key: string, row: NormalizedLogRow): void {
  out.rows.delete(key);
  out.unmeasured.set(key, {
    timestampMs: row.timestampMs,
    streamKey: row.streamKey,
    model: row.model,
    ordinal: row.ordinal,
    contradictory: true,
    outputTokens: row.outputTokens,
    ...(row.modelConflict ? { modelConflict: true } : {}),
  });
}

/**
 * Record a measured copy of a request. It keeps the time and order the request was first seen with
 * (D04) and the model by mergeModel(). A second measured copy is reconciled with the first counter
 * by counter (reconcileCopies); contradictory copies make the request unmeasured (R12, F03), and so
 * does a prompt counter an earlier unmeasured copy reported differently (T03).
 */
function putMeasured(out: SourceRows, key: string, row: Omit<NormalizedLogRow, "ordinal">, modelFromContext: boolean): void {
  const prev = out.rows.get(key);
  const marker = out.unmeasured.get(key);
  const first = prev ?? marker;
  const { model, conflict } = mergeModel(first, row.model, modelFromContext);
  const ordinal = first?.ordinal ?? out.seen++;
  const timestampMs = first?.timestampMs ?? row.timestampMs;
  const flags = conflict ? { modelConflict: true } : {};
  const outputTokens = Math.max(row.outputTokens, prev?.outputTokens ?? 0, marker?.outputTokens ?? 0);
  if (marker && (marker.contradictory || evidenceConflicts(marker.reported, row))) {
    Object.assign(marker, { model, outputTokens, contradictory: true }, flags);
    return;
  }
  if (prev) {
    const merged = reconcileCopies(prev, row);
    out.rows.delete(key);
    if (merged === null) {
      out.unmeasured.set(key, { timestampMs, streamKey: prev.streamKey, model, ordinal, contradictory: true, outputTokens, ...flags });
      return;
    }
    out.rows.set(key, { ...merged, timestampMs, model, ordinal, ...flags });
    return;
  }
  out.unmeasured.delete(key);
  out.rows.set(key, { ...row, outputTokens, timestampMs, model, ordinal, ...flags });
}

/**
 * Record an unmeasured copy of a request, unless some copy of it is already known. Its output count
 * still reaches the known copy: the final output of a measured request (F03). A copy whose own
 * counters contradict each other (marker.contradictory), or that reports a prompt counter another
 * copy reported differently (T03), leaves the request unmeasured whatever its other copies say, in
 * either order (N10).
 */
function putUnmeasured(out: SourceRows, key: string, marker: Omit<UnmeasuredMarker, "ordinal">, modelFromContext: boolean): void {
  keepEvidence(out, key, marker.reported);
  const known = out.rows.get(key) ?? out.unmeasured.get(key);
  if (known) {
    known.outputTokens = Math.max(known.outputTokens ?? 0, marker.outputTokens ?? 0);
    // Conflicting model evidence from the request itself leaves the model unknown (D04, F02).
    if (!modelFromContext) {
      const m = mergeModel(known, marker.model, false);
      known.model = m.model;
      if (m.conflict) known.modelConflict = true;
    }
    const row = out.rows.get(key);
    const earlier = row ? undefined : (known as UnmeasuredMarker);
    if (marker.contradictory || evidenceConflicts(marker.reported, row ?? earlier?.reported)) {
      if (row) markContradictory(out, key, row);
      else earlier!.contradictory = true;
    } else if (earlier && marker.reported) {
      earlier.reported = { ...earlier.reported, ...marker.reported };
    }
    return;
  }
  out.unmeasured.set(key, { ...marker, ordinal: out.seen++ });
}

function parseClaudeFile(out: SourceRows, scan: ScanState, logFile: LogFile): void {
  {
    const { path: file, text } = logFile;
    const lines = text.split(/\r?\n/);
    for (let lineNo = 0; lineNo < lines.length; lineNo++) {
      const line = lines[lineNo];
      if (!line.includes('"usage"')) continue;
      let d: Record<string, unknown>;
      try {
        d = JSON.parse(line) as Record<string, unknown>;
      } catch {
        noteMalformed(scan, file, lineNo);
        continue;
      }
      if (d.type !== "assistant") continue;
      const msg = d.message as Record<string, unknown> | undefined;
      if (!msg || typeof msg !== "object") continue;
      const usage = msg.usage as Record<string, unknown> | undefined;
      const model = typeof msg.model === "string" ? msg.model : "";
      if (!usage || !model.toLowerCase().startsWith("claude")) continue;

      const ts = parseTimestampMs(d.timestamp);
      if (ts === null) continue;

      const streamKey = `${file}::${String(d.agentId ?? "")}::${Boolean(d.isSidechain)}`;
      // Claude Code repeats one API response once per content block under the same IDs; collapse
      // those. A line with neither ID cannot be matched to another, so it stays its own request.
      const hasId = (typeof msg.id === "string" && msg.id) || (typeof d.requestId === "string" && d.requestId);
      const dedupeKey = hasId
        ? `${String(msg.id ?? "")}::${String(d.requestId ?? "")}::${streamKey}`
        : `line::${file}::${lineNo}`;

      // Same rule as the live parser: the write is measured by the aggregate, or by both TTL buckets
      // when the aggregate is absent (M4).
      const cc = (usage.cache_creation as Record<string, unknown> | undefined) ?? {};
      const w5 = optNum(cc.ephemeral_5m_input_tokens);
      const w1 = optNum(cc.ephemeral_1h_input_tokens);
      const aggregate = optNum(usage.cache_creation_input_tokens);
      const writeMeasured = aggregate !== undefined || (w5 !== undefined && w1 !== undefined);
      if (invalidCounter(usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens, cc.ephemeral_5m_input_tokens, cc.ephemeral_1h_input_tokens, usage.output_tokens)) {
        putUnmeasured(out, dedupeKey, { timestampMs: ts, streamKey, model, contradictory: true }, false);
        continue;
      }
      // Without both cache counters the hit rate and any loss are unknown, not 0. Any record with a
      // token in it counts (zero ordinary input with many reads is still a request).
      // Missing ordinary input is not a zero either (M4).
      if (optNum(usage.cache_read_input_tokens) === undefined || !writeMeasured || optNum(usage.input_tokens) === undefined) {
        const any =
          num(usage.input_tokens) + num(usage.cache_read_input_tokens) + num(aggregate) + num(w5) + num(w1) + num(usage.output_tokens);
        if (any > 0) {
          const reported = promptEvidence({
            inputTokens: optNum(usage.input_tokens),
            cacheReadTokens: optNum(usage.cache_read_input_tokens),
            cacheWriteTokens: aggregate,
            cacheWrite5mTokens: w5,
            cacheWrite1hTokens: w1,
          });
          putUnmeasured(out, dedupeKey, { timestampMs: ts, streamKey, model, outputTokens: num(usage.output_tokens), reported }, false);
        }
        continue;
      }
      const cr = num(usage.cache_read_input_tokens);
      const cw = aggregate ?? (w5 ?? 0) + (w1 ?? 0);
      const inp = num(usage.input_tokens);
      // The billed prompt: a write split larger than the aggregate counts in full (N05, as live).
      const total = effectivePromptTokens({
        inputTokens: inp, cacheReadTokens: cr, cacheWriteTokens: cw, cacheWrite5mTokens: w5, cacheWrite1hTokens: w1,
        outputTokens: 0, totalPromptTokens: cr + cw + inp,
      });
      // A request always has a prompt: zero prompt counters beside output are no measurement, and the
      // request still happened, so it interrupts the comparison around it (M4).
      if (total === 0) {
        if (num(usage.output_tokens) > 0) putUnmeasured(out, dedupeKey, { timestampMs: ts, streamKey, model, outputTokens: num(usage.output_tokens) }, false);
        continue;
      }

      const row: Omit<NormalizedLogRow, "ordinal"> = {
        timestampMs: ts,
        model,
        streamKey,
        inputTokens: inp,
        cacheReadTokens: cr,
        cacheWriteTokens: cw,
        cacheWrite5mTokens: w5,
        cacheWrite1hTokens: w1,
        outputTokens: num(usage.output_tokens),
        totalPromptTokens: total,
      };

      putMeasured(out, dedupeKey, row, false);
    }
  }
}

function parseCodexFile(out: SourceRows, scan: ScanState, logFile: LogFile): void {
  {
    const { path: file, text } = logFile;
    // No turn_context yet means the model is not known; it stays "" (unpriced), never a guess.
    let currentModel = "";
    const lines = text.split(/\r?\n/);
    for (let lineNo = 0; lineNo < lines.length; lineNo++) {
      const line = lines[lineNo];
      const head = line.slice(0, 400);
      const maybeContext = head.includes('"turn_context"');
      if (!maybeContext && !head.includes('"token_count"')) continue;
      let d: Record<string, unknown>;
      try {
        d = JSON.parse(line) as Record<string, unknown>;
      } catch {
        noteMalformed(scan, file, lineNo);
        // A context event that cannot be read still ends the previous context (conservative).
        if (maybeContext) currentModel = "";
        continue;
      }
      if (d.type === "turn_context") {
        // A new context replaces the old one: when it names no usable model, the model is unknown
        // from here on (the previous one is not carried over). Only the event's own type decides:
        // other events may mention "turn_context" in their text (R14).
        const model = (d.payload as { model?: unknown } | undefined)?.model;
        currentModel = typeof model === "string" && model.trim() ? model.trim() : "";
        continue;
      }
      const payload = d.payload as Record<string, unknown> | undefined;
      const info = payload?.info as Record<string, unknown> | undefined;
      if (!info) continue;

      const last = info.last_token_usage as Record<string, unknown> | undefined;
      const tot = info.total_token_usage as Record<string, unknown> | undefined;
      if (!last || !tot) continue;

      const ts = parseTimestampMs(d.timestamp);
      if (ts === null) continue;

      const prompt = num(last.input_tokens);
      const dedupeKey = `${file}::${num(tot.input_tokens)}:${num(tot.cached_input_tokens)}:${num(tot.output_tokens)}:${num(tot.total_tokens)}`;
      // A negative counter is no count (R14), and writes above the whole prompt are impossible
      // whatever the reads were (T03): checked before a copy without reads is taken as sparse.
      const reportedWrites = optNum(last.cache_write_input_tokens);
      if (
        invalidCounter(last.input_tokens, last.cached_input_tokens, last.cache_write_input_tokens, last.output_tokens) ||
        (reportedWrites !== undefined && reportedWrites > prompt)
      ) {
        putUnmeasured(out, dedupeKey, { timestampMs: ts, streamKey: file, model: currentModel, contradictory: true }, true);
        continue;
      }
      // input_tokens holds the cached tokens too, so more cached than prompt tokens is impossible:
      // contradictory, never clamped to a full hit (Neon S10). A promptless record with reads is too.
      const cached = optNum(last.cached_input_tokens);
      if (cached !== undefined && cached > prompt) {
        putUnmeasured(out, dedupeKey, { timestampMs: ts, streamKey: file, model: currentModel, outputTokens: num(last.output_tokens), contradictory: true }, true);
        continue;
      }
      // A request always has a prompt: zero prompt tokens beside output are no measurement, and the
      // request still happened, so it interrupts the comparison around it (as for Claude, M4).
      // Counters it reported, zeros included: Codex writes every counter of last_token_usage, so a
      // reported 0 beside a measured copy with the same totals is a different description of the
      // request, not a placeholder (Astra B10-04). A missing field is no evidence.
      if (prompt === 0) {
        if (num(last.output_tokens) > 0) {
          const explicit: PromptEvidence = {};
          if (optNum(last.input_tokens) !== undefined) explicit.totalPromptTokens = 0;
          if (cached !== undefined) explicit.cacheReadTokens = cached;
          if (reportedWrites !== undefined) explicit.cacheWriteTokens = reportedWrites;
          const reported = Object.keys(explicit).length > 0 ? explicit : undefined;
          putUnmeasured(out, dedupeKey, { timestampMs: ts, streamKey: file, model: currentModel, outputTokens: num(last.output_tokens), reported }, true);
        }
        continue;
      }

      if (cached === undefined) {
        // No cache-read counter: the hit rate and any loss are unknown, not 0. A reported write count
        // is kept as it is, 0 included (Neon U12, as for B10-04 above).
        const reported: PromptEvidence = { totalPromptTokens: prompt, ...(reportedWrites !== undefined ? { cacheWriteTokens: reportedWrites } : {}) };
        putUnmeasured(out, dedupeKey, { timestampMs: ts, streamKey: file, model: currentModel, outputTokens: num(last.output_tokens), reported }, true);
        continue;
      }

      const cr = cached;
      const cw = num(last.cache_write_input_tokens);
      // No write count is not an exact zero write (N06): a model with a write premium is then an estimate.
      const writeImplied = optNum(last.cache_write_input_tokens) === undefined;
      // input_tokens holds reads and writes alike (as in the live parser, src/providers/openai.ts):
      // what is left after both is the ordinary input (N10). A write count above the prompt left
      // after reads cannot all be writes, and which counter is wrong is unknown: unmeasured.
      if (cw > prompt - cr) {
        putUnmeasured(out, dedupeKey, { timestampMs: ts, streamKey: file, model: currentModel, outputTokens: num(last.output_tokens), contradictory: true }, true);
        continue;
      }
      putMeasured(out, dedupeKey, {
        timestampMs: ts,
        model: currentModel,
        streamKey: file,
        inputTokens: prompt - cr - cw,
        cacheReadTokens: cr,
        cacheWriteTokens: cw,
        outputTokens: num(last.output_tokens),
        totalPromptTokens: prompt,
        ...(writeImplied ? { cacheWriteImplied: true } : {}),
      }, true);
    }
  }
}

function rowUsage(r: NormalizedLogRow): TokenUsage {
  return {
    inputTokens: r.inputTokens,
    cacheReadTokens: r.cacheReadTokens,
    cacheWriteTokens: r.cacheWriteTokens,
    cacheWrite5mTokens: r.cacheWrite5mTokens,
    cacheWrite1hTokens: r.cacheWrite1hTokens,
    outputTokens: r.outputTokens,
    totalPromptTokens: r.totalPromptTokens,
    ...(r.cacheWriteImplied ? { cacheWriteImplied: true } : {}),
  };
}

function summarizeSource(
  source: LogSourceKind,
  filesScanned: number,
  parsed: SourceRows,
  minPromptTokens: number
): LogAuditSourceReport {
  settleCopies(parsed);
  const rows = [...parsed.rows.values()];
  const provider = source === "claude" ? "anthropic" : "openai";
  const streams = new Map<string, NormalizedLogRow[]>();

  let totalPromptTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let cacheWrite5mTokens = 0;
  let cacheWrite1hTokens = 0;
  let uncachedInputTokens = 0;
  let outputTokens = 0;
  let estimatedCacheReadCostUsd = 0;
  let estimatedCacheWriteCostUsd = 0;
  let estimatedUncachedInputCostUsd = 0;
  let costUncertainRequests = 0;
  const uncertainReasonCounts = new Map<CostUncertaintyReason, number>();
  let pricedRequests = 0;
  let unpricedRequests = 0;
  const unpricedModels = new Set<string>();

  for (const r of rows) {
    const list = streams.get(r.streamKey) ?? [];
    list.push(r);
    streams.set(r.streamKey, list);

    totalPromptTokens += r.totalPromptTokens;
    cacheReadTokens += r.cacheReadTokens;
    cacheWriteTokens += r.cacheWriteTokens;
    uncachedInputTokens += r.inputTokens;
    outputTokens += r.outputTokens;

    const est = estimateCost(r.model, rowUsage(r), 0, { provider, atMs: r.timestampMs });
    cacheWrite5mTokens += est.billedCacheWrite5mTokens;
    cacheWrite1hTokens += est.billedCacheWrite1hTokens;
    if (est.uncertain && est.pricingKnown) {
      costUncertainRequests++;
      for (const reason of new Set(est.uncertainReasons)) uncertainReasonCounts.set(reason, (uncertainReasonCounts.get(reason) ?? 0) + 1);
    }
    if (!est.pricingKnown) {
      unpricedRequests++;
      unpricedModels.add(r.model || "(unknown)");
      continue;
    }
    pricedRequests++;
    estimatedCacheReadCostUsd += est.cacheReadCostUsd;
    estimatedCacheWriteCostUsd += est.cacheWriteCostUsd;
    estimatedUncachedInputCostUsd += est.inputCostUsd;
  }

  let followupsChecked = 0;
  let lostEvents = 0;
  let lostTokens = 0;
  let lostEventUncachedInputTokens = 0;
  let estimatedWastedUsd = 0;
  let unpricedLossEvents = 0;
  const byCause: Record<string, LogAuditCauseSummary> = {};
  const examples: LogAuditLossExample[] = [];

  // Each stream in request order, unmeasured requests included as gaps: a request whose counters
  // are missing sits between its neighbours, so neither neighbour is compared across it (R05).
  const sequences = new Map<string, Array<NormalizedLogRow | UnmeasuredMarker>>();
  for (const [key, list] of streams) sequences.set(key, [...list]);
  for (const m of parsed.unmeasured.values()) {
    const list = sequences.get(m.streamKey) ?? [];
    list.push(m);
    sequences.set(m.streamKey, list);
  }
  const measured = (e: NormalizedLogRow | UnmeasuredMarker): e is NormalizedLogRow => "totalPromptTokens" in e;

  for (const list of sequences.values()) {
    // Ties keep the order the requests were first seen in (R05).
    list.sort((a, b) => a.timestampMs - b.timestampMs || a.ordinal - b.ordinal);
    for (let i = 1; i < list.length; i++) {
      const prevEntry = list[i - 1];
      const currEntry = list[i];
      if (!measured(prevEntry) || !measured(currEntry)) continue;
      const prev = prevEntry;
      const curr = currEntry;
      if (prev.totalPromptTokens < minPromptTokens) continue;
      // Skip compaction / prompt shrinkage (>20% drop)
      if (curr.totalPromptTokens < 0.8 * prev.totalPromptTokens) continue;

      followupsChecked++;
      if (curr.cacheReadTokens < 0.5 * prev.totalPromptTokens) {
        const gapSec = Math.max(0, (curr.timestampMs - prev.timestampMs) / 1000);
        // Only the prefix the previous request could have cached is lost; growth is new content.
        const lost = Math.max(0, Math.min(prev.totalPromptTokens, curr.totalPromptTokens) - curr.cacheReadTokens);
        const uncached = Math.max(0, curr.totalPromptTokens - curr.cacheReadTokens);
        // An unknown model on either side establishes neither a model change nor a same-model miss.
        const cause =
          !prev.model || !curr.model
            ? "UNKNOWN_MODEL"
            : prev.model !== curr.model
            ? "MODEL_CHANGED"
            : gapSec >= 3600
              ? "IDLE_OVER_1H"
              : gapSec >= 300
                ? "IDLE_5M_TO_60M"
                : "RAPID_SAME_MODEL_MISS";

        const lossEst = estimateCost(curr.model, { ...rowUsage(curr), outputTokens: 0 }, prev.totalPromptTokens, {
          provider,
          atMs: curr.timestampMs,
        });

        lostEvents++;
        lostTokens += lost;
        lostEventUncachedInputTokens += uncached;
        const entry = byCause[cause] ?? { events: 0, lostTokens: 0, estimatedWastedUsd: null, unpricedEvents: 0 };
        entry.events += 1;
        entry.lostTokens += lost;
        if (lossEst.pricingKnown) {
          estimatedWastedUsd += lossEst.wastedUsd;
          entry.estimatedWastedUsd = (entry.estimatedWastedUsd ?? 0) + lossEst.wastedUsd;
        } else {
          unpricedLossEvents++;
          entry.unpricedEvents += 1;
        }
        byCause[cause] = entry;

        examples.push({
          lostPrefixTokens: lost,
          uncachedTokens: uncached,
          idleSeconds: Math.round(gapSec),
          fromModel: prev.model,
          toModel: curr.model,
          prevPromptTokens: prev.totalPromptTokens,
          promptTokens: curr.totalPromptTokens,
          cachedReadTokens: curr.cacheReadTokens,
          cause,
        });
      }
    }
  }

  examples.sort((a, b) => b.lostPrefixTokens - a.lostPrefixTokens);
  const priced = <T,>(v: T): T | null => (pricedRequests > 0 ? v : null);

  return {
    source,
    filesScanned,
    requests: rows.length,
    streams: streams.size,
    totalPromptTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    uncachedInputTokens,
    outputTokens,
    weightedCacheHitRate: totalPromptTokens > 0 ? cacheReadTokens / totalPromptTokens : null,
    unmeasuredRequests: parsed.unmeasured.size,
    estimatedInputCostUsd: priced(estimatedCacheReadCostUsd + estimatedCacheWriteCostUsd + estimatedUncachedInputCostUsd),
    estimatedCacheReadCostUsd: priced(estimatedCacheReadCostUsd),
    estimatedCacheWriteCostUsd: priced(estimatedCacheWriteCostUsd),
    estimatedUncachedInputCostUsd: priced(estimatedUncachedInputCostUsd),
    costUncertainRequests,
    // In the order the reasons are declared, so the report does not depend on which request came first.
    costUncertainReasons: Object.fromEntries(
      (Object.keys(COST_UNCERTAIN_LABEL) as CostUncertaintyReason[]).filter((r) => uncertainReasonCounts.has(r)).map((r) => [r, uncertainReasonCounts.get(r)!])
    ),
    pricedRequests,
    unpricedRequests,
    priceCoverage: rows.length > 0 ? pricedRequests / rows.length : null,
    unpricedModels: [...unpricedModels].sort(compareCodeUnits),
    followupsChecked,
    lostEvents,
    lostTokens,
    lostEventUncachedInputTokens,
    estimatedWastedUsd: lostEvents > 0 && unpricedLossEvents === lostEvents ? null : estimatedWastedUsd,
    unpricedLossEvents,
    byCause,
    worstLosses: examples.slice(0, 5),
  };
}

export interface AuditLogsOptions {
  claudeDir?: string;
  codexDir?: string;
  /** Optional single path (file or directory) to scan for both Claude and Codex logs. */
  path?: string;
  /** Minimum previous prompt size in tokens to count a follow-up prefix loss (default: 10,000). */
  minPromptTokens?: number;
}

/**
 * Audit local Claude Code and Codex JSONL logs. Throws LogAuditError when an explicitly named
 * path (path, claudeDir or codexDir) is missing or unreadable; default locations that do not
 * exist are simply skipped.
 */
export function auditLocalLogs(options: AuditLogsOptions = {}): LogAuditReport {
  const home = homedir();
  const minPromptTokens = options.minPromptTokens ?? 10_000;
  const sources: LogAuditSourceReport[] = [];
  const scan = newScanState();

  const load = (root: string, explicit: boolean, parsers: Array<(file: LogFile) => void>): number => {
    const paths: string[] = [];
    collectJsonlFiles(root, paths, scan, explicit);
    const explicitFile = explicit && paths.length === 1 && paths[0] === root ? root : undefined;
    return forEachLogFile(paths, scan, explicitFile, parsers);
  };
  const has = (r: SourceRows): boolean => r.rows.size > 0 || r.unmeasured.size > 0;

  // An empty path (an unset shell variable) is a path that does not exist, never the default
  // locations (eighth review, R14).
  if (options.path !== undefined) {
    const claude = newSourceRows();
    const codex = newSourceRows();
    const read = load(options.path, true, [(f) => parseClaudeFile(claude, scan, f), (f) => parseCodexFile(codex, scan, f)]);
    if (has(claude)) sources.push(summarizeSource("claude", read, claude, minPromptTokens));
    if (has(codex)) sources.push(summarizeSource("codex", read, codex, minPromptTokens));
  } else {
    const claudeExplicit = options.claudeDir !== undefined;
    const codexExplicit = options.codexDir !== undefined;
    const claude = newSourceRows();
    const claudeRead = load(options.claudeDir ?? join(home, ".claude", "projects"), claudeExplicit, [
      (f) => parseClaudeFile(claude, scan, f),
    ]);
    if (claudeRead > 0 || claudeExplicit) sources.push(summarizeSource("claude", claudeRead, claude, minPromptTokens));

    const codex = newSourceRows();
    const codexRead = load(options.codexDir ?? join(home, ".codex", "sessions"), codexExplicit, [
      (f) => parseCodexFile(codex, scan, f),
    ]);
    if (codexRead > 0 || codexExplicit) sources.push(summarizeSource("codex", codexRead, codex, minPromptTokens));
  }

  const { malformedKeys: _drop, ...scanSummary } = scan;
  return {
    schemaVersion: LOG_AUDIT_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    scan: scanSummary,
    sources,
  };
}

/** "-$1.23", "-$1.23 known + 2 unpriced", or "price unknown". */
function formatWasted(usd: number | null, unpriced: number): string {
  if (usd === null) return "price unknown";
  return `-$${usd.toFixed(2)}${unpriced > 0 ? ` known + ${unpriced} unpriced` : ""}`;
}

export function formatLogAuditReport(report: LogAuditReport): string {
  const scanNote =
    report.scan.filesSkipped > 0 || report.scan.malformedLines > 0
      ? `  Skipped: ${report.scan.filesSkipped} unreadable file(s), ${report.scan.malformedLines} malformed line(s).`
      : null;
  if (report.sources.length === 0) {
    const lines = [
      report.scan.filesFound > 0
        ? `[kvdiff] Scanned ${report.scan.filesFound} JSONL file(s); no Claude Code or Codex usage records found.`
        : "[kvdiff] No Claude Code (~/.claude/projects) or Codex (~/.codex/sessions) JSONL logs found.",
    ];
    if (scanNote) lines.push(scanNote);
    return lines.join("\n");
  }

  const lines: string[] = [
    `[kvdiff] Offline Prompt-Cache Log Audit (list-rate USD estimates, prices as of ${PRICING_AS_OF})`,
  ];
  if (scanNote) lines.push(scanNote);
  for (const s of report.sources) {
    const hitPct = s.weightedCacheHitRate === null ? "n/a" : `${(s.weightedCacheHitRate * 100).toFixed(2)}%`;
    lines.push("");
    lines.push(
      `=== ${s.source.toUpperCase()} (${s.requests.toLocaleString("en-US")} requests across ${s.filesScanned} files) ===`
    );
    lines.push(
      `  Prompt tokens: ${s.totalPromptTokens.toLocaleString("en-US")} | Cache hit: ${hitPct} | Cache write: ${s.cacheWriteTokens.toLocaleString("en-US")} tok`
    );
    if (s.requests === 0) {
      // Nothing was measured, so there is no spend to price: not a missing price (Neon T15).
      lines.push("  Est. input spend: n/a (no measured requests)");
    } else if (s.estimatedInputCostUsd === null) {
      lines.push(`  Est. input spend: price unknown (${s.unpricedRequests} requests without a verified price)`);
    } else {
      const coverage =
        s.unpricedRequests > 0 && s.priceCoverage !== null
          ? ` for ${s.pricedRequests} of ${s.requests} requests (${Math.round(s.priceCoverage * 100)}% priced)`
          : "";
      lines.push(
        `  Est. input spend: $${s.estimatedInputCostUsd.toFixed(2)}${coverage} (read $${(s.estimatedCacheReadCostUsd ?? 0).toFixed(2)}, write $${(s.estimatedCacheWriteCostUsd ?? 0).toFixed(2)}, uncached $${(s.estimatedUncachedInputCostUsd ?? 0).toFixed(2)})`
      );
    }
    lines.push(
      `  Prefix losses: ${s.lostEvents} of ${s.followupsChecked} follow-ups (${s.lostTokens.toLocaleString("en-US")} lost prefix tok, ${s.lostEventUncachedInputTokens.toLocaleString("en-US")} uncached input tok, est. ${formatWasted(s.estimatedWastedUsd, s.unpricedLossEvents)})`
    );
    if (s.unpricedRequests > 0) {
      lines.push(
        `  Note: ${s.unpricedRequests} request(s) without a verified price (${s.unpricedModels.join(", ")}) are left out of the $ estimates, not counted as $0.`
      );
    }
    if (s.unmeasuredRequests > 0) {
      lines.push(
        `  Note: ${s.unmeasuredRequests} request(s) without cache counters left out of the totals, hit rate and losses (unmeasured, not 0).`
      );
    }
    if (s.costUncertainRequests > 0) {
      const reasons = (Object.entries(s.costUncertainReasons) as Array<[CostUncertaintyReason, number]>)
        .map(([reason, count]) => `${COST_UNCERTAIN_LABEL[reason] ?? reason} (${count})`)
        .join("; ");
      lines.push(`  Note: ${s.costUncertainRequests} request(s) priced on an assumption: ${reasons}.`);
    }
    const causeEntries = Object.entries(s.byCause).sort((a, b) => b[1].lostTokens - a[1].lostTokens);
    for (const [cause, info] of causeEntries) {
      lines.push(
        `    - ${cause}: ${info.events} events, ${info.lostTokens.toLocaleString("en-US")} tok (est. ${formatWasted(info.estimatedWastedUsd, info.unpricedEvents)})`
      );
    }
    if (s.byCause.RAPID_SAME_MODEL_MISS?.events) {
      lines.push(
        `  Tip: ${s.byCause.RAPID_SAME_MODEL_MISS.events} rapid same-model misses (<5m) are prime candidates for live byte-diff debugging via \`kvdiff -- <agent>\`.`
      );
    }
  }
  return lines.join("\n");
}
