/**
 * Lossless JSON span helpers for request healing.
 *
 * Healing must never re-serialize a request: `JSON.parse` + `JSON.stringify` rounds
 * integers beyond 2^53, rewrites `1.0` / `1e2`, drops unicode escapes and changes
 * whitespace. These helpers locate byte ranges inside the ORIGINAL buffer so the
 * healer can move or replace whole values while every other byte is forwarded as-is.
 *
 * All structural JSON characters are ASCII, so scanning raw UTF-8 bytes is safe:
 * bytes of multi-byte code points are always >= 0x80 and never collide with them.
 * Callers must validate the buffer with `JSON.parse` first; the scanners assume
 * well-formed JSON and throw `JsonSpanError` on anything unexpected.
 */

export class JsonSpanError extends Error {}

export interface JsonSpan {
  /** Inclusive start byte offset of the value. */
  start: number;
  /** Exclusive end byte offset of the value. */
  end: number;
}

export interface JsonMemberSpan {
  key: string;
  /** Offset of the opening quote of the key. */
  keyStart: number;
  value: JsonSpan;
}

export interface JsonObjectSpans extends JsonSpan {
  members: JsonMemberSpan[];
}

export interface JsonArraySpans extends JsonSpan {
  elements: JsonSpan[];
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const COMMA = 0x2c;
const COLON = 0x3a;

function isWs(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

export function skipWs(buf: Buffer, pos: number): number {
  let i = pos;
  while (i < buf.length && isWs(buf[i])) i++;
  return i;
}

function skipString(buf: Buffer, pos: number): number {
  let i = pos + 1;
  while (i < buf.length) {
    const b = buf[i];
    if (b === BACKSLASH) {
      i += 2;
    } else if (b === QUOTE) {
      return i + 1;
    } else {
      i++;
    }
  }
  throw new JsonSpanError("unterminated string");
}

/** Returns the exclusive end offset of the JSON value starting at `pos`. Iterative, so deep nesting is safe. */
export function skipValue(buf: Buffer, pos: number): number {
  const first = buf[pos];
  if (first === QUOTE) return skipString(buf, pos);
  if (first === OPEN_BRACE || first === OPEN_BRACKET) {
    let depth = 0;
    let i = pos;
    while (i < buf.length) {
      const b = buf[i];
      if (b === QUOTE) {
        i = skipString(buf, i);
        continue;
      }
      if (b === OPEN_BRACE || b === OPEN_BRACKET) depth++;
      else if (b === CLOSE_BRACE || b === CLOSE_BRACKET) {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    throw new JsonSpanError("unterminated container");
  }
  // Scalar: number, true, false, null
  let i = pos;
  while (i < buf.length) {
    const b = buf[i];
    if (b === COMMA || b === CLOSE_BRACE || b === CLOSE_BRACKET || isWs(b)) break;
    i++;
  }
  if (i === pos) throw new JsonSpanError(`unexpected byte at ${pos}`);
  return i;
}

/**
 * How many object and array span reads ran since the last reset. A cheap counter so tests can
 * assert that a healing pass walks a request a bounded number of times (no quadratic rescans).
 */
export const jsonSpanReadCounts = { objects: 0, arrays: 0 };

export function resetJsonSpanReadCounts(): void {
  jsonSpanReadCounts.objects = 0;
  jsonSpanReadCounts.arrays = 0;
}

/** Shallow member spans of the object starting at `pos` (which must be `{`). */
export function readObject(buf: Buffer, pos: number): JsonObjectSpans {
  if (buf[pos] !== OPEN_BRACE) throw new JsonSpanError(`expected object at ${pos}`);
  jsonSpanReadCounts.objects++;
  const members: JsonMemberSpan[] = [];
  let i = skipWs(buf, pos + 1);
  if (buf[i] === CLOSE_BRACE) return { start: pos, end: i + 1, members };
  for (;;) {
    if (buf[i] !== QUOTE) throw new JsonSpanError(`expected key at ${i}`);
    const keyStart = i;
    const keyEnd = skipString(buf, i);
    const key = JSON.parse(buf.toString("utf8", keyStart, keyEnd)) as string;
    i = skipWs(buf, keyEnd);
    if (buf[i] !== COLON) throw new JsonSpanError(`expected ':' at ${i}`);
    const valueStart = skipWs(buf, i + 1);
    const valueEnd = skipValue(buf, valueStart);
    members.push({ key, keyStart, value: { start: valueStart, end: valueEnd } });
    i = skipWs(buf, valueEnd);
    if (buf[i] === COMMA) {
      i = skipWs(buf, i + 1);
      continue;
    }
    if (buf[i] === CLOSE_BRACE) return { start: pos, end: i + 1, members };
    throw new JsonSpanError(`expected ',' or '}' at ${i}`);
  }
}

/** Shallow element spans of the array starting at `pos` (which must be `[`). */
export function readArray(buf: Buffer, pos: number): JsonArraySpans {
  if (buf[pos] !== OPEN_BRACKET) throw new JsonSpanError(`expected array at ${pos}`);
  jsonSpanReadCounts.arrays++;
  const elements: JsonSpan[] = [];
  let i = skipWs(buf, pos + 1);
  if (buf[i] === CLOSE_BRACKET) return { start: pos, end: i + 1, elements };
  for (;;) {
    const end = skipValue(buf, i);
    elements.push({ start: i, end });
    i = skipWs(buf, end);
    if (buf[i] === COMMA) {
      i = skipWs(buf, i + 1);
      continue;
    }
    if (buf[i] === CLOSE_BRACKET) return { start: pos, end: i + 1, elements };
    throw new JsonSpanError(`expected ',' or ']' at ${i}`);
  }
}

export function isObjectAt(buf: Buffer, span: JsonSpan): boolean {
  return buf[span.start] === OPEN_BRACE;
}

export function isArrayAt(buf: Buffer, span: JsonSpan): boolean {
  return buf[span.start] === OPEN_BRACKET;
}

export function isStringAt(buf: Buffer, span: JsonSpan): boolean {
  return buf[span.start] === QUOTE;
}

/**
 * Length in bytes of the well-formed UTF-8 sequence that starts at `i` and ends before `end`, or 0
 * when the bytes there are not one (Unicode 15, table 3-7: no overlong forms, no surrogates,
 * nothing past U+10FFFF). A decoder turns each malformed byte into a replacement character of its
 * own, so a walk that trusted the lead byte would count fewer characters than the decoded text has.
 */
function utf8SequenceLength(buf: Buffer, i: number, end: number): number {
  const b = buf[i];
  const cont = (at: number, lo = 0x80, hi = 0xbf): boolean => at < end && buf[at] >= lo && buf[at] <= hi;
  if (b >= 0xc2 && b <= 0xdf) return cont(i + 1) ? 2 : 0;
  if (b >= 0xe0 && b <= 0xef) {
    const second = b === 0xe0 ? cont(i + 1, 0xa0) : b === 0xed ? cont(i + 1, 0x80, 0x9f) : cont(i + 1);
    return second && cont(i + 2) ? 3 : 0;
  }
  if (b >= 0xf0 && b <= 0xf4) {
    const second = b === 0xf0 ? cont(i + 1, 0x90) : b === 0xf4 ? cont(i + 1, 0x80, 0x8f) : cont(i + 1);
    return second && cont(i + 2) && cont(i + 3) ? 4 : 0;
  }
  return 0;
}

/**
 * Raw byte offsets of a JSON string's decoded UTF-16 positions: `offsets[i]` is where decoded
 * code unit `i` starts inside `buf`, and `offsets[length]` is the closing quote. Linear in the
 * string's bytes. An escape (`\n`, `\u00e9`) maps to its whole escape sequence; a surrogate pair
 * written raw as 4 UTF-8 bytes gives both of its code units the same start offset. Throws
 * `JsonSpanError` when the string's bytes are not well-formed UTF-8 (N04): the offsets would not
 * line up with the decoded text, and an edit placed by them would land on other bytes.
 */
export function stringUnitOffsets(buf: Buffer, span: JsonSpan): number[] {
  const offsets: number[] = [];
  let i = span.start + 1;
  const end = span.end - 1;
  while (i < end) {
    const b = buf[i];
    if (b === BACKSLASH) {
      offsets.push(i);
      i += buf[i + 1] === 0x75 /* u */ ? 6 : 2;
    } else if (b < 0x80) {
      offsets.push(i);
      i += 1;
    } else {
      const length = utf8SequenceLength(buf, i, end);
      if (length === 0) throw new JsonSpanError(`malformed UTF-8 at ${i}`);
      offsets.push(i);
      if (length === 4) offsets.push(i); // astral code point: two UTF-16 code units
      i += length;
    }
  }
  if (i !== end) throw new JsonSpanError(`escape runs past the string at ${end}`);
  offsets.push(end);
  return offsets;
}

/** Decodes a JSON string value span; returns undefined for non-strings. */
export function readString(buf: Buffer, span: JsonSpan): string | undefined {
  if (!isStringAt(buf, span)) return undefined;
  return JSON.parse(buf.toString("utf8", span.start, span.end)) as string;
}

/**
 * Finds the single member named `key`. Returns undefined when absent and throws when the
 * key is duplicated, because the upstream's choice between duplicates is not ours to make.
 */
export function findMember(obj: JsonObjectSpans, key: string): JsonMemberSpan | undefined {
  let found: JsonMemberSpan | undefined;
  for (const m of obj.members) {
    if (m.key !== key) continue;
    if (found) throw new JsonSpanError(`duplicate key ${JSON.stringify(key)}`);
    found = m;
  }
  return found;
}

export function hasDuplicateKeys(obj: JsonObjectSpans): boolean {
  const seen = new Set<string>();
  for (const m of obj.members) {
    if (seen.has(m.key)) return true;
    seen.add(m.key);
  }
  return false;
}

export interface ByteEdit {
  start: number;
  end: number;
  bytes: Buffer;
}

/** Applies non-overlapping edits to `buf`; every byte outside the edited ranges is copied verbatim. */
export function applyEdits(buf: Buffer, edits: ByteEdit[]): Buffer {
  if (edits.length === 0) return buf;
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  const parts: Buffer[] = [];
  let cursor = 0;
  for (const edit of sorted) {
    if (edit.start < cursor) throw new JsonSpanError("overlapping edits");
    parts.push(buf.subarray(cursor, edit.start), edit.bytes);
    cursor = edit.end;
  }
  parts.push(buf.subarray(cursor));
  return Buffer.concat(parts);
}
