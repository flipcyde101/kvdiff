import type { ProviderKind } from "../types.js";
import { comparableMessage, hasBillingLine, listWithoutBreakpoints, messageWithoutBreakpoints } from "./anthropic-forms.js";
import { geminiSystemKeys, nestsDeeperThan } from "./jsonpath.js";
import { sliceUtf8SafeWithOffset } from "./lcp.js";

/**
 * Section-aware cache-break locator.
 *
 * Providers do not cache the raw request JSON. They render the request into a
 * token sequence in a fixed order (Anthropic: tools, system, messages; OpenAI
 * chat and llama.cpp chat templates: system message, tools, conversation;
 * Gemini: systemInstruction, tools, contents) and cache a prefix of that.
 * The order of keys in the JSON body has nothing to do with it, so comparing
 * the first differing byte of the raw body points at the wrong place whenever
 * a client serializes `messages` before `system` or `tools` (the appended
 * message is then always the first raw difference).
 *
 * This module compares the cache-relevant sections in render order and returns
 * the earliest real break, with a byte offset and JSONPath into the current body.
 */

export type PathSeg = string | number;

export type BreakSection = "tools" | "system" | "history";

export interface SectionBreak {
  /** Earliest changed section in render order, or null when the cached prefix is intact. */
  section: BreakSection | null;
  /** Path segments of the first changed value. */
  path: PathSeg[] | null;
  byteOffset: number | null;
  jsonPath: string | null;
  prevSnippet: string;
  currSnippet: string;
  prevHighlightOffset: number | null;
  currHighlightOffset: number | null;
  /** True when the previous request is an exact prefix (only new turns were appended, or nothing changed). */
  appendOnly: boolean;
  /** Rough count of prompt bytes, in render order, that stayed identical before the break. */
  stablePrefixBytes: number;
}

interface FixedSection {
  type: "fixed";
  section: BreakSection;
  path: PathSeg[];
  prevPath?: PathSeg[];
}

interface HistorySection {
  type: "history";
  path: PathSeg[];
  startIndex: number;
}

type Section = FixedSection | HistorySection;

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function formatJsonPath(path: PathSeg[]): string {
  let out = "$";
  for (const seg of path) {
    if (typeof seg === "number") out += `[${seg}]`;
    else if (IDENT_RE.test(seg)) out += `.${seg}`;
    else out += `[${JSON.stringify(seg)}]`;
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function getAt(root: unknown, path: PathSeg[]): unknown {
  let cur: unknown = root;
  for (const seg of path) {
    if (typeof seg === "number") {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[seg];
    } else {
      if (!isRecord(cur)) return undefined;
      cur = cur[seg];
    }
  }
  return cur;
}

function isSystemRole(msg: unknown): boolean {
  return isRecord(msg) && (msg.role === "system" || msg.role === "developer");
}

/**
 * A section's value as compared. Anthropic clients move the cache_control breakpoint to the newest
 * message every turn, and the marker is not part of the cached prefix, so it is removed where the
 * Messages API defines it (each tool, each system block, a message, its content blocks and a
 * tool_result's blocks): a key named cache_control anywhere else, a tool schema's property or a
 * tool call's argument, is prompt content (Neon S13, as compaction.ts does since T01). Removing a
 * key leaves every other key and index where it was, so a path found here is a path in the body.
 */
function fixedComparable(provider: ProviderKind, v: unknown): unknown {
  return provider === "anthropic" ? listWithoutBreakpoints(v) : v;
}

function messageComparable(provider: ProviderKind, m: unknown): unknown {
  return provider === "anthropic" ? messageWithoutBreakpoints(m) : m;
}

/** No key is ignored at every depth: breakpoints are removed where they are defined (see above). */
const NO_IGNORED = new Set<string>();

function leadingSystemCount(arr: unknown): number {
  if (!Array.isArray(arr)) return 0;
  let count = 0;
  while (count < arr.length && isSystemRole(arr[count])) {
    count++;
  }
  return count;
}

/** A Responses API continuation: a non-empty previous_response_id. */
/** A completion prompt (text or token ids), as opposed to a Responses stored-prompt reference. */
function isRawPrompt(v: unknown): boolean {
  return typeof v === "string" || Array.isArray(v);
}

function continuesResponse(obj: Record<string, unknown>): boolean {
  return typeof obj.previous_response_id === "string" && obj.previous_response_id.length > 0;
}

function cacheSections(
  provider: ProviderKind,
  prevObj: Record<string, unknown>,
  currObj: Record<string, unknown>
): Section[] {
  if (provider === "anthropic") {
    return [
      { type: "fixed", section: "tools", path: ["tools"] },
      { type: "fixed", section: "system", path: ["system"] },
      { type: "history", path: ["messages"], startIndex: 0 },
    ];
  }

  if (provider === "gemini") {
    // Neon U14: a body naming the instruction both ways is compared under both spellings.
    const currSys = geminiSystemKeys(currObj);
    const prevSys = geminiSystemKeys(prevObj);
    // Neon V20: an instruction on one side only is reported under the spelling that side used; null
    // and omitted are both no instruction, so two requests without one have no system section.
    const only = currSys[0] ?? prevSys[0];
    const system: Section[] =
      currSys.length > 1 || prevSys.length > 1
        ? (["systemInstruction", "system_instruction"] as const).map((k): Section => ({ type: "fixed", section: "system", path: [k] }))
        : only === undefined
          ? []
          : [{ type: "fixed", section: "system", path: [currSys[0] ?? only], prevPath: [prevSys[0] ?? only] }];
    return [
      ...system,
      { type: "fixed", section: "tools", path: ["tools"] },
      { type: "history", path: ["contents"], startIndex: 0 },
    ];
  }

  // OpenAI-compatible: Chat Completions (OpenAI, llama.cpp, vLLM), Responses API, plain completions.
  if (Array.isArray(currObj.messages) || Array.isArray(prevObj.messages)) {
    const sysCount = Math.max(leadingSystemCount(prevObj.messages), leadingSystemCount(currObj.messages));
    const sections: Section[] = [];
    for (let i = 0; i < sysCount; i++) {
      sections.push({ type: "fixed", section: "system", path: ["messages", i] });
    }
    sections.push({ type: "fixed", section: "tools", path: ["tools"] });
    // Chat's legacy function definitions are tools too (Neon S03).
    sections.push({ type: "fixed", section: "tools", path: ["functions"] });
    sections.push({ type: "history", path: ["messages"], startIndex: sysCount });
    return sections;
  }

  const responses =
    "input" in currObj || "instructions" in currObj || "input" in prevObj || "instructions" in prevObj ||
    continuesResponse(prevObj) || continuesResponse(currObj);
  if (responses) {
    const sections: Section[] = [{ type: "fixed", section: "system", path: ["instructions"] }];
    // With previous_response_id the server keeps the earlier input items, leading system and
    // developer items included, and the body carries only new ones: when either request is such a
    // continuation their `input` arrays are not two versions of one history, so only
    // `instructions` and `tools`, which every request sends in full, are compared (N11).
    if (continuesResponse(prevObj) || continuesResponse(currObj)) {
      // A stored prompt template (`prompt: { id }`) renders in front of the input, like instructions (V18).
      if (!isRawPrompt(prevObj.prompt) && !isRawPrompt(currObj.prompt)) sections.push({ type: "fixed", section: "system", path: ["prompt"] });
      sections.push({ type: "fixed", section: "tools", path: ["tools"] });
      return sections;
    }
    const sysCount = Math.max(leadingSystemCount(prevObj.input), leadingSystemCount(currObj.input));
    for (let i = 0; i < sysCount; i++) {
      sections.push({ type: "fixed", section: "system", path: ["input", i] });
    }
    sections.push({ type: "fixed", section: "tools", path: ["tools"] });
    sections.push({ type: "history", path: ["input"], startIndex: sysCount });
    return sections;
  }

  if ("prompt" in currObj || "prompt" in prevObj) {
    // llama.cpp /completion and OpenAI-style /v1/completions: one raw prompt string.
    return [{ type: "history", path: ["prompt"], startIndex: 0 }];
  }

  return [{ type: "fixed", section: "tools", path: ["tools"] }];
}

/**
 * First structural difference between two JSON values, in serialization order.
 * Returns the path (relative) of the differing value, or null when equal.
 */
export function firstStructuralDiff(prev: unknown, curr: unknown, ignore: Set<string>): PathSeg[] | null {
  if (prev === curr) return null;
  if (Array.isArray(prev) && Array.isArray(curr)) {
    const n = Math.min(prev.length, curr.length);
    for (let i = 0; i < n; i++) {
      const d = firstStructuralDiff(prev[i], curr[i], ignore);
      if (d) return [i, ...d];
    }
    return prev.length === curr.length ? null : [n];
  }
  if (isRecord(prev) && isRecord(curr)) {
    const pk = Object.keys(prev).filter((k) => !ignore.has(k));
    const ck = Object.keys(curr).filter((k) => !ignore.has(k));
    const n = Math.max(pk.length, ck.length);
    for (let i = 0; i < n; i++) {
      // Key order matters: tool schemas are rendered as JSON text in key order.
      // Report the object itself; the byte comparison then lands on the first moved key.
      if (pk[i] !== ck[i]) return [];
      const d = firstStructuralDiff(prev[pk[i]], curr[ck[i]], ignore);
      if (d) return [ck[i], ...d];
    }
    return null;
  }
  return [];
}

// ---------------------------------------------------------------------------
// Byte-span locator over raw JSON (keeps offsets exact, including whitespace).
// ---------------------------------------------------------------------------

interface Span {
  /** Start of the member including its key (objects) or of the value (arrays). */
  memberStart: number;
  start: number;
  /** Exclusive end of the value. */
  end: number;
}

function skipWs(buf: Buffer, i: number): number {
  while (i < buf.length) {
    const b = buf[i];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) i++;
    else break;
  }
  return i;
}

function skipString(buf: Buffer, i: number): number {
  // buf[i] is the opening quote; returns index after the closing quote.
  i++;
  while (i < buf.length) {
    const b = buf[i];
    if (b === 0x5c) {
      i += 2;
      continue;
    }
    if (b === 0x22) return i + 1;
    i++;
  }
  return buf.length;
}

function skipValue(buf: Buffer, i: number): number {
  i = skipWs(buf, i);
  const b = buf[i];
  if (b === 0x22) return skipString(buf, i);
  if (b === 0x7b || b === 0x5b) {
    let depth = 0;
    while (i < buf.length) {
      const c = buf[i];
      if (c === 0x22) {
        i = skipString(buf, i);
        continue;
      }
      if (c === 0x7b || c === 0x5b) depth++;
      else if (c === 0x7d || c === 0x5d) {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    return buf.length;
  }
  while (i < buf.length) {
    const c = buf[i];
    if (c === 0x2c || c === 0x7d || c === 0x5d || c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) break;
    i++;
  }
  return i;
}

function rootStart(buf: Buffer): number {
  let i = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) i = 3;
  return skipWs(buf, i);
}

/** Byte span of the value at `path`, or null when it does not exist. */
export function locateValueSpan(buf: Buffer, path: PathSeg[]): Span | null {
  let i = rootStart(buf);
  let span: Span = { memberStart: i, start: i, end: skipValue(buf, i) };
  for (const seg of path) {
    i = span.start;
    const open = buf[i];
    if (typeof seg === "string") {
      if (open !== 0x7b) return null;
      i = skipWs(buf, i + 1);
      let found: Span | null = null;
      while (i < buf.length && buf[i] !== 0x7d) {
        if (buf[i] !== 0x22) return null;
        const keyStart = i;
        const keyEnd = skipString(buf, i);
        let key: string;
        try {
          key = JSON.parse(buf.subarray(keyStart, keyEnd).toString("utf8")) as string;
        } catch {
          return null;
        }
        i = skipWs(buf, keyEnd);
        if (buf[i] !== 0x3a) return null;
        const valStart = skipWs(buf, i + 1);
        const valEnd = skipValue(buf, valStart);
        if (key === seg) found = { memberStart: keyStart, start: valStart, end: valEnd }; // last duplicate wins, like JSON.parse
        i = skipWs(buf, valEnd);
        if (buf[i] === 0x2c) i = skipWs(buf, i + 1);
      }
      if (!found) return null;
      span = found;
    } else {
      if (open !== 0x5b) return null;
      i = skipWs(buf, i + 1);
      let idx = 0;
      let found: Span | null = null;
      while (i < buf.length && buf[i] !== 0x5d) {
        const valStart = i;
        const valEnd = skipValue(buf, valStart);
        // Every pass must consume a value, and values are separated by commas: a malformed array
        // has no element spans (N27).
        if (valEnd <= valStart) return null;
        if (idx === seg) {
          found = { memberStart: valStart, start: valStart, end: valEnd };
          break;
        }
        idx++;
        i = skipWs(buf, valEnd);
        if (i < buf.length && buf[i] !== 0x5d) {
          if (buf[i] !== 0x2c) return null;
          i = skipWs(buf, i + 1);
        }
      }
      if (!found) return null;
      span = found;
    }
  }
  return span;
}

function firstDiffIn(a: Buffer, aStart: number, aEnd: number, b: Buffer, bStart: number, bEnd: number): number {
  const n = Math.min(aEnd - aStart, bEnd - bStart);
  for (let k = 0; k < n; k++) {
    if (a[aStart + k] !== b[bStart + k]) return k;
  }
  return n;
}

/** Byte offsets (prev, curr) of the change at `path`, which must be a reported structural difference. */
function pinpoint(
  prevBuf: Buffer,
  currBuf: Buffer,
  currPath: PathSeg[],
  prevPath: PathSeg[] = currPath
): { prevOffset: number; currOffset: number } {
  const ps = locateValueSpan(prevBuf, prevPath);
  const cs = locateValueSpan(currBuf, currPath);
  const last = currPath[currPath.length - 1];
  const fromKey = typeof last === "string" && prevPath[prevPath.length - 1] === last;

  if (ps && cs) {
    const pStart = fromKey ? ps.memberStart : ps.start;
    const cStart = fromKey ? cs.memberStart : cs.start;
    const k = firstDiffIn(prevBuf, pStart, ps.end, currBuf, cStart, cs.end);
    // A differing key name sits before the value; otherwise look inside the value.
    return { prevOffset: pStart + k, currOffset: cStart + k };
  }
  if (cs) {
    // Value added in the current request.
    const parentPrev = locateValueSpan(prevBuf, prevPath.slice(0, -1));
    return { prevOffset: parentPrev ? Math.max(parentPrev.start, parentPrev.end - 1) : 0, currOffset: cs.memberStart };
  }
  // Value removed from the current request: point at the closing bracket of its parent.
  const parentCurr = locateValueSpan(currBuf, currPath.slice(0, -1));
  return {
    prevOffset: ps ? ps.memberStart : 0,
    currOffset: parentCurr ? Math.max(parentCurr.start, parentCurr.end - 1) : 0,
  };
}

/**
 * The Responses API takes `input: "hi"` as shorthand for one user message. The conversation
 * fingerprint hashes it as `{ role: "user", content: "hi" }` (see extractConversationFingerprint),
 * so a request that sends that item in an array continues the string's conversation; the same
 * equivalence holds here (N26).
 */
function isShorthandFor(text: unknown, item: unknown, ignore: Set<string>): boolean {
  return typeof text === "string" && item !== undefined && firstStructuralDiff({ role: "user", content: text }, item, ignore) === null;
}

function spanByteLength(buf: Buffer, path: PathSeg[]): number {
  const sp = locateValueSpan(buf, path);
  return sp ? Math.max(0, sp.end - sp.start) : 0;
}

/**
 * Claude Code's billing line (see hasBillingLine) follows the first message: when both requests
 * carry one and their first messages differ, a change of the line alone is not where the prompt
 * changed. With the same first message it stays a system prompt change, as anything else would.
 */
function billingFollowsFirstMessage(prevObj: Record<string, unknown>, currObj: Record<string, unknown>, ignore: Set<string>): boolean {
  if (!hasBillingLine(prevObj.system) || !hasBillingLine(currObj.system)) return false;
  const first = (obj: Record<string, unknown>): unknown =>
    Array.isArray(obj.messages) ? messageWithoutBreakpoints(comparableMessage(obj.messages[0])) : undefined;
  return firstStructuralDiff(first(prevObj), first(currObj), ignore) !== null;
}

function emptyResult(appendOnly: boolean): SectionBreak {
  return {
    section: null,
    path: null,
    byteOffset: null,
    jsonPath: null,
    prevSnippet: "",
    currSnippet: "",
    prevHighlightOffset: null,
    currHighlightOffset: null,
    appendOnly,
    stablePrefixBytes: 0,
  };
}

/**
 * Compare two request bodies section by section in the provider's render order.
 * Returns null when either body is not a JSON object (callers fall back to raw byte LCP).
 */
export function findSectionBreak(
  provider: ProviderKind,
  prevBuf: Buffer,
  currBuf: Buffer,
  parsedPrev?: Record<string, unknown>,
  parsedCurr?: Record<string, unknown>
): SectionBreak | null {
  let prevObj: unknown = parsedPrev;
  let currObj: unknown = parsedCurr;
  try {
    if (prevObj === undefined) prevObj = JSON.parse(prevBuf.toString("utf8"));
    if (currObj === undefined) currObj = JSON.parse(currBuf.toString("utf8"));
  } catch {
    return null;
  }
  if (!isRecord(prevObj) || !isRecord(currObj)) return null;
  // A body nested too deep to walk is left to the byte comparison (N22).
  if (nestsDeeperThan(prevObj) || nestsDeeperThan(currObj)) return null;

  const ignore = NO_IGNORED;
  const sections = cacheSections(provider, prevObj, currObj);
  let stable = 0;

  const report = (
    section: BreakSection,
    path: PathSeg[],
    rootLen: number,
    prevPath: PathSeg[] = path
  ): SectionBreak => {
    const { prevOffset, currOffset } = pinpoint(prevBuf, currBuf, path, prevPath);
    const sectionSpan = locateValueSpan(currBuf, path.slice(0, rootLen));
    const withinSection = sectionSpan ? Math.max(0, currOffset - sectionSpan.start) : 0;
    const prevSlice = sliceUtf8SafeWithOffset(prevBuf, prevOffset);
    const currSlice = sliceUtf8SafeWithOffset(currBuf, currOffset);
    return {
      section,
      path,
      byteOffset: currOffset,
      jsonPath: formatJsonPath(path),
      prevSnippet: prevSlice.snippet,
      currSnippet: currSlice.snippet,
      prevHighlightOffset: prevSlice.highlightOffset,
      currHighlightOffset: currSlice.highlightOffset,
      appendOnly: false,
      stablePrefixBytes: stable + withinSection,
    };
  };

  for (const sec of sections) {
    if (sec.type === "fixed") {
      const prevBase = sec.prevPath ?? sec.path;
      const pv = fixedComparable(provider, getAt(prevObj, prevBase));
      const cv = fixedComparable(provider, getAt(currObj, sec.path));
      let d = firstStructuralDiff(pv, cv, ignore);
      if (d && provider === "anthropic" && sec.section === "system" && billingFollowsFirstMessage(prevObj, currObj, ignore)) {
        // The rest of the system prompt, at its own index (both arrays start with the line).
        const rest = firstStructuralDiff((pv as unknown[]).slice(1), (cv as unknown[]).slice(1), ignore);
        d = rest === null ? null : [(rest[0] as number) + 1, ...rest.slice(1)];
      }
      if (d) return report(sec.section, [...sec.path, ...d], sec.path.length, [...prevBase, ...d]);
      if (cv !== undefined) stable += spanByteLength(currBuf, sec.path);
      continue;
    }

    const pv = getAt(prevObj, sec.path);
    const cv = getAt(currObj, sec.path);

    if (typeof pv === "string" && typeof cv === "string") {
      if (cv.startsWith(pv)) {
        stable += Buffer.byteLength(pv, "utf8");
        continue;
      }
      return report("history", sec.path, sec.path.length);
    }

    if (sec.path.length === 1 && sec.path[0] === "input") {
      // Responses shorthand (N26). The array form continues the string: its first item is the
      // string's message and the rest is appended.
      if (Array.isArray(cv) && isShorthandFor(pv, cv[sec.startIndex], ignore)) {
        stable += spanByteLength(currBuf, [...sec.path, sec.startIndex]);
        continue;
      }
      // The string form of the one message the baseline sent as an array: nothing changed.
      if (Array.isArray(pv) && pv.length === sec.startIndex + 1 && isShorthandFor(cv, pv[sec.startIndex], ignore)) {
        stable += spanByteLength(currBuf, sec.path);
        continue;
      }
    }

    if (Array.isArray(pv) && Array.isArray(cv)) {
      for (let i = sec.startIndex; i < pv.length; i++) {
        if (i >= cv.length) {
          // Conversation was truncated or compacted. Every item the request kept is in `stable`
          // already, so the offset of the array's closing bracket is not added on top (N28).
          return { ...report("history", [...sec.path, i], sec.path.length), stablePrefixBytes: stable };
        }
        const pm = messageComparable(provider, pv[i]);
        const cm = messageComparable(provider, cv[i]);
        const d = firstStructuralDiff(pm, cm, ignore);
        // A one-part text list and the equal string are one message to Anthropic (see comparableMessage).
        const asSent =
          d !== null && provider === "anthropic"
            ? firstStructuralDiff(messageWithoutBreakpoints(comparableMessage(pv[i])), messageWithoutBreakpoints(comparableMessage(cv[i])), ignore)
            : d;
        if (d !== null && asSent !== null) {
          // When only the content's spelling differs there, the change is elsewhere in the message
          // (eighth review, R20). comparableMessage rewrites the content only, so the path holds.
          const at = d[0] === "content" && asSent[0] !== "content" ? asSent : d;
          return report("history", [...sec.path, i, ...at], sec.path.length + 1);
        }
        stable += spanByteLength(currBuf, [...sec.path, i]);
      }
      continue;
    }

    const d = firstStructuralDiff(pv, cv, ignore);
    if (d) return report("history", [...sec.path, ...d], sec.path.length);
  }

  // No cached section changed. Point at where the new content starts, when there is any.
  const result = emptyResult(true);
  result.stablePrefixBytes = stable;
  const hist = sections.find((s): s is HistorySection => s.type === "history");
  if (hist) {
    const pv = getAt(prevObj, hist.path);
    const cv = getAt(currObj, hist.path);
    // A string the loop above accepted is the Responses shorthand for one item (N26).
    const prevItems = Array.isArray(pv) ? pv.length : typeof pv === "string" ? hist.startIndex + 1 : null;
    if (prevItems !== null && Array.isArray(cv) && cv.length > prevItems) {
      const path = [...hist.path, prevItems];
      const span = locateValueSpan(currBuf, path);
      if (span) {
        result.path = path;
        result.byteOffset = span.start;
        result.jsonPath = formatJsonPath(path);
        const currSlice = sliceUtf8SafeWithOffset(currBuf, span.start);
        result.currSnippet = currSlice.snippet;
        result.currHighlightOffset = currSlice.highlightOffset;
        const prevHist = locateValueSpan(prevBuf, hist.path);
        if (prevHist) {
          const prevSlice = sliceUtf8SafeWithOffset(prevBuf, Math.max(prevHist.start, prevHist.end - 1));
          result.prevSnippet = prevSlice.snippet;
          result.prevHighlightOffset = prevSlice.highlightOffset;
        }
      }
    }
  }
  return result;
}
