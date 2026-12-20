import type { ProviderKind } from "../types.js";
import {
  applyEdits,
  findMember,
  hasDuplicateKeys,
  isArrayAt,
  isObjectAt,
  readArray,
  readObject,
  readString,
  skipWs,
  stringUnitOffsets,
  type ByteEdit,
  type JsonArraySpans,
  type JsonObjectSpans,
  type JsonSpan,
} from "./json-spans.js";

/*
 * Request healing is LOSSLESS by construction: it never re-serializes a request.
 * `--heal` only permutes the original bytes of whole tool definitions inside the
 * `tools` array (and Gemini `functionDeclarations`). Schema key order, number
 * spellings (`1.0`, `1e2`, integers beyond 2^53), string escapes and whitespace are
 * forwarded exactly as the client sent them, and every byte outside the edited spans
 * is copied verbatim. Recursive schema-key sorting was removed on purpose: it could
 * change valid JSON values (see review finding H2) and is not offered.
 */

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortKeyOf(buf: Buffer, span: JsonSpan): string {
  if (!isObjectAt(buf, span)) return "";
  const obj = readObject(buf, span.start);
  const name = findMember(obj, "name");
  if (name) {
    const s = readString(buf, name.value);
    if (s !== undefined) return s;
  }
  const fn = findMember(obj, "function");
  if (fn && isObjectAt(buf, fn.value)) {
    const fnName = findMember(readObject(buf, fn.value.start), "name");
    if (fnName) {
      const s = readString(buf, fnName.value);
      if (s !== undefined) return s;
    }
  }
  return "";
}

/** Stable sort of element indexes by tool name. */
function sortedOrder(keys: string[], indexes: number[]): number[] {
  return [...indexes].sort((a, b) => compareCodeUnit(keys[a], keys[b]) || a - b);
}

/**
 * Rebuilds an array with its elements permuted: separators and whitespace stay in their
 * original slots, and each element keeps its original bytes unless `replacement` has it.
 */
function permuteArray(
  buf: Buffer,
  arr: JsonArraySpans,
  order: number[],
  replacement: Map<number, Buffer> = new Map()
): Buffer {
  const els = arr.elements;
  const parts: Buffer[] = [buf.subarray(arr.start, els[0].start)];
  for (let slot = 0; slot < els.length; slot++) {
    const src = order[slot];
    parts.push(replacement.get(src) ?? buf.subarray(els[src].start, els[src].end));
    const gapEnd = slot + 1 < els.length ? els[slot + 1].start : arr.end;
    parts.push(buf.subarray(els[slot].end, gapEnd));
  }
  return Buffer.concat(parts);
}

function isIdentity(order: number[]): boolean {
  return order.every((v, i) => v === i);
}

function isWsByte(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

/** Object bytes with member `idx` removed, keeping the remaining members' bytes untouched. */
function withoutMember(buf: Buffer, obj: JsonObjectSpans, idx: number): Buffer {
  const m = obj.members[idx];
  if (obj.members.length === 1) {
    return Buffer.concat([buf.subarray(obj.start, m.keyStart), buf.subarray(m.value.end, obj.end)]);
  }
  if (idx > 0) {
    const prev = obj.members[idx - 1];
    return Buffer.concat([buf.subarray(obj.start, prev.value.end), buf.subarray(m.value.end, obj.end)]);
  }
  const next = obj.members[1];
  return Buffer.concat([buf.subarray(obj.start, m.keyStart), buf.subarray(next.keyStart, obj.end)]);
}

/** Object bytes with `memberBytes` appended as the last member, reusing the object's own indentation. */
function withMemberAppended(buf: Buffer, obj: JsonObjectSpans, memberBytes: Buffer): Buffer {
  if (obj.members.length === 0) {
    return Buffer.concat([buf.subarray(obj.start, obj.start + 1), memberBytes, buf.subarray(obj.start + 1, obj.end)]);
  }
  const last = obj.members[obj.members.length - 1];
  let wsStart = last.keyStart;
  while (wsStart > obj.start + 1 && isWsByte(buf[wsStart - 1])) wsStart--;
  return Buffer.concat([
    buf.subarray(obj.start, last.value.end),
    Buffer.from(",", "utf8"),
    buf.subarray(wsStart, last.keyStart),
    memberBytes,
    buf.subarray(last.value.end, obj.end),
  ]);
}

/**
 * Anthropic tools: partition at every `cache_control` breakpoint so mid-list breakpoints
 * stay in place, sort within each segment, and keep each segment's breakpoint on the
 * segment's LAST position after sorting. When the breakpoint tool moves, its original
 * `"cache_control": ...` member bytes are cut out and appended to the new last tool.
 */
function reorderAnthropicTools(buf: Buffer, arr: JsonArraySpans): Buffer | null {
  const els = arr.elements;
  const keys = els.map((el) => sortKeyOf(buf, el));
  const objects = els.map((el) => (isObjectAt(buf, el) ? readObject(buf, el.start) : null));
  const ccIndex = objects.map((obj) => {
    if (!obj) return -1;
    findMember(obj, "cache_control"); // throws on duplicates
    return obj.members.findIndex((m) => m.key === "cache_control");
  });

  const order: number[] = [];
  const replacement = new Map<number, Buffer>();
  let segment: number[] = [];
  const flush = (breakpoint: number | null): void => {
    let sorted = sortedOrder(keys, segment);
    if (breakpoint !== null) {
      const newLast = sorted[sorted.length - 1];
      if (newLast !== breakpoint) {
        const target = objects[newLast];
        const source = objects[breakpoint]!;
        if (!target) {
          sorted = segment; // cannot carry the breakpoint onto a non-object; keep this segment as sent
        } else {
          const member = source.members[ccIndex[breakpoint]];
          replacement.set(breakpoint, withoutMember(buf, source, ccIndex[breakpoint]));
          replacement.set(newLast, withMemberAppended(buf, target, buf.subarray(member.keyStart, member.value.end)));
        }
      }
    }
    order.push(...sorted);
    segment = [];
  };

  for (let i = 0; i < els.length; i++) {
    segment.push(i);
    if (ccIndex[i] >= 0) flush(i);
  }
  if (segment.length > 0) flush(null);

  if (isIdentity(order)) return null;
  return permuteArray(buf, arr, order, replacement);
}

function reorderPlain(buf: Buffer, arr: JsonArraySpans): Buffer | null {
  const keys = arr.elements.map((el) => sortKeyOf(buf, el));
  const order = sortedOrder(
    keys,
    arr.elements.map((_, i) => i)
  );
  if (isIdentity(order)) return null;
  return permuteArray(buf, arr, order);
}

/**
 * `prompt_cache_key` is accepted only by OpenAI Chat Completions and the Responses API.
 * Other OpenAI routes (embeddings, legacy completions, files, ...) must never receive it.
 */
export function acceptsPromptCacheKey(provider: ProviderKind, pathname: string): boolean {
  if (provider !== "openai") return false;
  const clean = pathname.replace(/\/+$/, "");
  return /(?:^|\/)(?:chat\/completions|responses)$/i.test(clean);
}

/**
 * The generation operation a request was recognized as, from its provider route. Each operation
 * has one request shape kvdiff knows how to heal; a body that does not have it is never changed.
 * - `anthropic.messages` (`/v1/messages`): `messages` array
 * - `openai.chat` (`chat/completions`): `messages` array
 * - `openai.responses` (`responses`): `input` string or array
 * - `openai.completions` (legacy `completions`) and `llamacpp.completion` (`/completion`): no
 *   supported healing (no tool list, no prompt_cache_key); always forwarded unchanged
 * - `gemini.generateContent` (`:generateContent` / `:streamGenerateContent`): `contents` array
 */
export type HealOperation =
  | "anthropic.messages"
  | "openai.chat"
  | "openai.responses"
  | "openai.completions"
  | "llamacpp.completion"
  | "gemini.generateContent";

/** Operation for a provider generation route (already matched as a generation endpoint), or null. */
export function healOperationForRoute(provider: ProviderKind, generationPath: string): HealOperation | null {
  const clean = generationPath.replace(/\/+$/, "");
  if (provider === "anthropic") return /^\/v1\/messages$/.test(clean) ? "anthropic.messages" : null;
  if (provider === "gemini") return /:(?:generateContent|streamGenerateContent)$/.test(clean) ? "gemini.generateContent" : null;
  if (/(?:^|\/)chat\/completions$/.test(clean)) return "openai.chat";
  if (/(?:^|\/)responses$/.test(clean)) return "openai.responses";
  if (/(?:^|\/)completions$/.test(clean)) return "openai.completions";
  if (provider === "local-openai" && /^\/completion$/.test(clean)) return "llamacpp.completion";
  return null;
}

/** Library default when a caller names no operation: the provider's main generation call. */
function defaultOperation(provider: ProviderKind, root: JsonObjectSpans): HealOperation {
  if (provider === "anthropic") return "anthropic.messages";
  if (provider === "gemini") return "gemini.generateContent";
  return findMember(root, "messages") ? "openai.chat" : "openai.responses";
}

/** Whether `span` is an object whose member `key` is a JSON string. */
function hasStringMember(buf: Buffer, span: JsonSpan, key: string): boolean {
  if (!isObjectAt(buf, span)) return false;
  const value = findMember(readObject(buf, span.start), key)?.value;
  return value !== undefined && readString(buf, value) !== undefined;
}

/**
 * True when the body has the request shape of `operation` (see HealOperation), down to its
 * elements: every chat / Messages message is an object with a string `role`, every Responses input
 * item an object with a string `role` or `type`, every Gemini content an object. Anything else is
 * a payload kvdiff does not know, and it is forwarded byte-for-byte.
 */
function hasOperationShape(buf: Buffer, root: JsonObjectSpans, operation: HealOperation): boolean {
  const member = (key: string) => findMember(root, key)?.value;
  const elements = (span: JsonSpan | undefined) => (span !== undefined && isArrayAt(buf, span) ? readArray(buf, span.start).elements : null);
  switch (operation) {
    case "anthropic.messages":
    case "openai.chat": {
      const messages = elements(member("messages"));
      return messages !== null && messages.every((el) => hasStringMember(buf, el, "role"));
    }
    case "openai.responses": {
      const input = member("input");
      if (input === undefined) return false;
      if (buf[input.start] === 0x22) return true;
      const items = elements(input);
      return items !== null && items.every((el) => hasStringMember(buf, el, "role") || hasStringMember(buf, el, "type"));
    }
    case "gemini.generateContent": {
      const contents = elements(member("contents"));
      return contents !== null && contents.every((el) => isObjectAt(buf, el));
    }
    default:
      return false;
  }
}

/** A tool definition kvdiff can sort: an object with a non-empty name (`name` or `function.name`). */
function isNamedDefinition(buf: Buffer, el: JsonSpan): boolean {
  return isObjectAt(buf, el) && sortKeyOf(buf, el) !== "";
}

export interface HealOptions {
  /**
   * The recognized generation operation (see `healOperationForRoute`). The body must have that
   * operation's shape before any transformation runs. Omitted: the provider's main generation call.
   */
  operation?: HealOperation;
  /** Reorder tool definitions by name, moving their original bytes (default: true). */
  sortTools?: boolean;
  /**
   * Auto-inject a stable prompt_cache_key on OpenAI requests when absent. Callers must pass it
   * only for endpoints where `acceptsPromptCacheKey` is true; it applies only to the `openai.chat`
   * and `openai.responses` operations, with their request shapes.
   */
  cacheKey?: string;
  /**
   * Pin standalone harness clock fields in system prompts to the baseline turn: a dedicated
   * field (`Current time: ...`, `Current date and time: ...`) at a line or sentence start whose
   * whole value is the clock, or a whole line stating the clock (`Today's date is ...`). Never
   * prose such as "only when the date is ..." or a rule that follows the value ("Current time:
   * 17:00 or later requires approval"). Only the value's bytes are replaced, and only when every
   * other character of the text is identical. See `CLOCK_FIELD_RE`, `clockFieldEnds` and
   * `CLOCK_LINE_RE`.
   */
  healTimestamps?: boolean;
  /** Baseline raw JSON body from the previous turn in this conversation thread. */
  baselineBody?: string;
}

/** A date, date-time or clock time value, e.g. `2026-12-17`, `2026-12-17T10:00:00Z`, `10:00:00 UTC`. */
const CLOCK_VALUE = String.raw`(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?(?: ?(?:UTC|GMT))?)?|\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?: ?(?:UTC|GMT|Z))?)(?![\d:]|\.\d)`;

/** Field labels harnesses write for the CURRENT clock, followed by `:` or `=` (`Current time: ...`). */
const FIELD_LABEL = String.raw`(?:current\s+(?:utc\s+|local\s+|system\s+)?(?:date\s*(?:and|&|/)\s*time|date\s*time|datetime|timestamp|date|time|utc)|today(?:'s|’s)?\s+date)`;

/** Sentence-style clock statements, accepted only as a whole line of their own (`Today is ...`). */
const LINE_LABEL = String.raw`(?:today(?:'s|’s)?\s+date\s+is|today\s+is|(?:the\s+)?current\s+(?:date|time|date\s+and\s+time)\s+is)`;

/** Start of a line, optionally a list bullet (`- `, `* `, `• `). */
const LINE_START = String.raw`^[ \t]*(?:[-*•][ \t]+)?`;

/**
 * A dedicated clock field: `<label>: <value>` (or `=`) that starts a line or follows a sentence
 * or field boundary (`. `, `! `, `? `, `; `, `| `). `Escalate when Current time: ...` is prose,
 * not a field. Its value must also END the field; see `clockFieldEnds`.
 */
const CLOCK_FIELD_RE = new RegExp(
  String.raw`(?:${LINE_START}|(?<=[.!?;|][ \t]+))(${FIELD_LABEL}[ \t]*[:=][ \t]*)(${CLOCK_VALUE})`,
  "gim"
);

/** Another clock field right after a `;` or `|` separator (`Current date: X; Current time: Y`). */
const NEXT_FIELD_RE = new RegExp(String.raw`^[ \t]*[;|][ \t]*${FIELD_LABEL}[ \t]*[:=]`, "i");

/** Words that continue a condition into the next sentence (`17:00. Or later, ...`). */
const CONTINUATION_RE = /^(?:or|and|but|nor|unless|until|after|before|then|otherwise|onwards|later|earlier|only|except)\b/i;

/**
 * Whether the clock value ending at `at` is the WHOLE value of its field: nothing follows it on
 * the line, or only a closing `.`/`;`/`|`, or an unambiguous boundary before more content (a new
 * sentence that is not a continuation, another field, a table cell). Plain whitespace followed by
 * prose (`Current time: 17:00 or later requires approval`) is a rule, not a field, and so is a
 * comma clause.
 */
function clockFieldEnds(text: string, at: number): boolean {
  const lineEnd = text.slice(at).search(/[\r\n\u2028\u2029]/);
  const rest = lineEnd < 0 ? text.slice(at) : text.slice(at, at + lineEnd);
  if (/^[ \t]*[.;|]?[ \t]*$/.test(rest)) return true;
  if (NEXT_FIELD_RE.test(rest)) return true;
  // A table cell: `| Current time: 09:00 | Model: x |`.
  if (/^[ \t]+\|[ \t]/.test(rest)) return true;
  const sentence = /^[.!?][ \t]+(\S.*)$/.exec(rest);
  return sentence !== null && /^[A-Z<*•-]/.test(sentence[1]) && !CONTINUATION_RE.test(sentence[1]);
}

/** A whole line that only states the clock: `Today is 2026-12-17.`, `Today's date is ...`. */
const CLOCK_LINE_RE = new RegExp(String.raw`${LINE_START}(${LINE_LABEL}[ \t]+)(${CLOCK_VALUE})(?=[ \t]*\.?[ \t]*(?:\r?\n|$))`, "gim");

/** Decoded [start, end) of each recognized clock value in `text`, in order and non-overlapping. */
function clockValueSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const re of [CLOCK_FIELD_RE, CLOCK_LINE_RE]) {
    for (const m of text.matchAll(re)) {
      const valueStart = (m.index ?? 0) + m[0].length - m[2].length;
      const valueEnd = valueStart + m[2].length;
      if (re === CLOCK_FIELD_RE && !clockFieldEnds(text, valueEnd)) continue;
      spans.push([valueStart, valueEnd]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  return spans.filter((s, i) => i === 0 || s[0] >= spans[i - 1][1]);
}

/**
 * When `currText` differs from `prevText` ONLY inside recognized clock values (and both have the
 * same number of them), the [currSpan, baselineValue] pairs that reproduce `prevText`; else null.
 */
function clockPins(prevText: string | undefined, currText: string | undefined): Array<{ span: [number, number]; value: string }> | null {
  if (prevText === undefined || currText === undefined || prevText === currText) return null;
  const prev = clockValueSpans(prevText);
  const curr = clockValueSpans(currText);
  if (prev.length === 0 || prev.length !== curr.length) return null;
  let pLast = 0;
  let cLast = 0;
  const pins: Array<{ span: [number, number]; value: string }> = [];
  for (let i = 0; i < prev.length; i++) {
    if (prevText.slice(pLast, prev[i][0]) !== currText.slice(cLast, curr[i][0])) return null;
    const value = prevText.slice(prev[i][0], prev[i][1]);
    if (value !== currText.slice(curr[i][0], curr[i][1])) pins.push({ span: curr[i], value });
    pLast = prev[i][1];
    cLast = curr[i][1];
  }
  if (prevText.slice(pLast) !== currText.slice(cLast)) return null;
  return pins;
}

type TextSpans = Map<string, JsonSpan>;

/**
 * System-prompt string spans keyed by their position (`system`, `system.3`, `parts.0`,
 * `instructions`, `messages.2`), found in ONE walk: each relevant array and element is read once.
 * Only the operation's own fields are read: Chat Completions has leading system/developer
 * messages, the Responses API has `instructions`. A gateway extension of the other name is not
 * part of the operation and is never rewritten.
 */
function systemTextSpans(provider: ProviderKind, operation: HealOperation, buf: Buffer, root: JsonObjectSpans): TextSpans {
  const out: TextSpans = new Map();
  const member = (obj: JsonObjectSpans, key: string) => findMember(obj, key)?.value;
  const elementsOf = (span: JsonSpan | undefined) => (span && isArrayAt(buf, span) ? readArray(buf, span.start).elements : []);
  const textOf = (el: JsonSpan, key: string) => (isObjectAt(buf, el) ? member(readObject(buf, el.start), key) : undefined);
  if (provider === "anthropic") {
    const system = member(root, "system");
    if (system && !isArrayAt(buf, system)) out.set("system", system);
    elementsOf(system).forEach((el, i) => {
      const text = textOf(el, "text");
      if (text) out.set(`system.${i}`, text);
    });
    return out;
  }
  if (provider === "gemini") {
    const si = member(root, "systemInstruction") ?? member(root, "system_instruction");
    const parts = si && isObjectAt(buf, si) ? member(readObject(buf, si.start), "parts") : undefined;
    elementsOf(parts).forEach((el, i) => {
      const text = textOf(el, "text");
      if (text) out.set(`parts.${i}`, text);
    });
    return out;
  }
  // OpenAI / local-openai: Responses `instructions`, or Chat Completions leading system/developer messages
  if (operation === "openai.responses") {
    const instructions = member(root, "instructions");
    if (instructions) out.set("instructions", instructions);
    return out;
  }
  if (operation !== "openai.chat") return out;
  const messages = elementsOf(member(root, "messages"));
  for (let i = 0; i < messages.length; i++) {
    if (!isObjectAt(buf, messages[i])) break;
    const msg = readObject(buf, messages[i].start);
    const roleSpan = member(msg, "role");
    const role = roleSpan ? readString(buf, roleSpan) : undefined;
    if (role !== "system" && role !== "developer") break;
    const content = member(msg, "content");
    if (content) out.set(`messages.${i}`, content);
  }
  return out;
}

/**
 * Byte edits that pin each changed clock value in `curr` to the baseline's value. Only the value's
 * own bytes are replaced; every other byte of the string, escapes included, stays as sent. A
 * value whose bytes are escaped in the current request is left alone.
 */
function timestampEdits(
  provider: ProviderKind,
  operation: HealOperation,
  curr: Buffer,
  currRoot: JsonObjectSpans,
  baselineBody: string
): ByteEdit[] {
  try {
    JSON.parse(baselineBody);
  } catch {
    return [];
  }
  const base = Buffer.from(baselineBody, "utf8");
  const baseStart = skipWs(base, 0);
  if (!isObjectAt(base, { start: baseStart, end: base.length })) return [];
  const baseRoot = readObject(base, baseStart);
  if (hasDuplicateKeys(baseRoot)) return [];

  const baseSpans = systemTextSpans(provider, operation, base, baseRoot);
  const edits: ByteEdit[] = [];
  for (const [key, cSpan] of systemTextSpans(provider, operation, curr, currRoot)) {
    const bSpan = baseSpans.get(key);
    if (!bSpan) continue;
    const currText = readString(curr, cSpan);
    const pins = clockPins(readString(base, bSpan), currText);
    if (!pins || pins.length === 0 || currText === undefined) continue;
    const offsets = stringUnitOffsets(curr, cSpan);
    const fieldEdits: ByteEdit[] = [];
    for (const { span, value } of pins) {
      const start = offsets[span[0]];
      const end = offsets[span[1]];
      // Clock values are plain ASCII; escaped spellings are not rewritten.
      if (curr.toString("latin1", start, end) !== currText.slice(span[0], span[1])) {
        fieldEdits.length = 0;
        break;
      }
      fieldEdits.push({ start, end, bytes: Buffer.from(value, "utf8") });
    }
    edits.push(...fieldEdits);
  }
  return edits;
}

export function healRequestPayload(
  provider: ProviderKind,
  rawBody: Buffer,
  options?: HealOptions
): { body: Buffer; changes: string[] } {
  const unchanged = { body: rawBody, changes: [] as string[] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return unchanged;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return unchanged;
  }

  try {
    const root = readObject(rawBody, skipWs(rawBody, 0));
    // The upstream's choice between duplicate keys is not ours to second-guess
    if (hasDuplicateKeys(root)) return unchanged;

    const operation = options?.operation ?? defaultOperation(provider, root);
    if (!hasOperationShape(rawBody, root, operation)) return unchanged;

    const edits: ByteEdit[] = [];
    const changes: string[] = [];

    const toolsMember = findMember(root, "tools");
    if (options?.sortTools !== false && toolsMember && isArrayAt(rawBody, toolsMember.value)) {
      const toolsArr = readArray(rawBody, toolsMember.value.start);
      // Every tool must be an object (a definition); anything else is not a shape kvdiff sorts.
      // Gemini tool entries hold the declarations; elsewhere each tool needs its own name, so a
      // built-in tool (`{"type":"web_search"}`) keeps the list as sent.
      const sortable =
        provider === "gemini"
          ? toolsArr.elements.every((el) => isObjectAt(rawBody, el))
          : toolsArr.elements.every((el) => isNamedDefinition(rawBody, el));
      if (toolsArr.elements.length > 0 && sortable) {
        if (provider === "gemini") {
          let declCount = 0;
          for (const entry of toolsArr.elements) {
            if (!isObjectAt(rawBody, entry)) continue;
            const block = readObject(rawBody, entry.start);
            for (const declKey of ["functionDeclarations", "function_declarations"]) {
              const decls = findMember(block, declKey);
              if (!decls || !isArrayAt(rawBody, decls.value)) continue;
              const declArr = readArray(rawBody, decls.value.start);
              if (declArr.elements.length === 0) continue;
              if (!declArr.elements.every((el) => isNamedDefinition(rawBody, el))) continue;
              const bytes = reorderPlain(rawBody, declArr);
              if (bytes) {
                edits.push({ start: declArr.start, end: declArr.end, bytes });
                declCount += declArr.elements.length;
              }
            }
          }
          if (declCount > 0) changes.push(`reordered ${declCount} Gemini function declarations by name`);
        } else {
          const bytes =
            provider === "anthropic" ? reorderAnthropicTools(rawBody, toolsArr) : reorderPlain(rawBody, toolsArr);
          if (bytes) {
            edits.push({ start: toolsArr.start, end: toolsArr.end, bytes });
            changes.push(`reordered ${toolsArr.elements.length} tool definitions by name`);
          }
        }
      }
    }

    if (options?.healTimestamps && options.baselineBody) {
      const tsEdits = timestampEdits(provider, operation, rawBody, root, options.baselineBody);
      if (tsEdits.length > 0) {
        edits.push(...tsEdits);
        changes.push("pinned volatile system timestamp to baseline");
      }
    }

    const keyedOperation = operation === "openai.chat" || operation === "openai.responses";
    if (options?.cacheKey && provider === "openai" && keyedOperation && !findMember(root, "prompt_cache_key")) {
      const value = JSON.stringify(options.cacheKey);
      const last = root.members[root.members.length - 1];
      edits.push(
        last
          ? { start: last.value.end, end: last.value.end, bytes: Buffer.from(`,"prompt_cache_key":${value}`, "utf8") }
          : { start: root.start + 1, end: root.start + 1, bytes: Buffer.from(`"prompt_cache_key":${value}`, "utf8") }
      );
      changes.push(`injected stable prompt_cache_key (${options.cacheKey})`);
    }

    if (edits.length === 0) return unchanged;
    const body = applyEdits(rawBody, edits);
    JSON.parse(body.toString("utf8")); // defensive: never forward something we broke
    return { body, changes };
  } catch {
    return unchanged;
  }
}
