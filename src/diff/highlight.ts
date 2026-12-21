/** Characters that end a JSON token: quotes, structure, separators and whitespace. */
const TOKEN_END = /["',:{}[\]\s\\]/;
const MAX_CHANGED = 64;
/** Characters that must match again after a change for the two sides to count as back in step. */
const RESYNC_RUN = 4;

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** True when index i falls between the two halves of a surrogate pair. */
function splitsPair(s: string, i: number): boolean {
  return i > 0 && i < s.length && isLow(s.charCodeAt(i)) && isHigh(s.charCodeAt(i - 1));
}

function validOffset(v: number | null | undefined, len: number): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), len) : null;
}

/**
 * The fewest characters to skip on each side, after the divergence, before the two snippets agree
 * again: RESYNC_RUN equal characters, or both remaining tails identical. Null when they do not line
 * up within MAX_CHANGED characters on either side.
 */
function resync(a: string, ai: number, b: string, bi: number): { a: number; b: number } | null {
  for (let d = 0; d <= 2 * MAX_CHANGED; d++) {
    for (let i = Math.max(0, d - MAX_CHANGED); i <= Math.min(d, MAX_CHANGED); i++) {
      const j = d - i;
      const ra = a.length - (ai + i);
      const rb = b.length - (bi + j);
      if (ra < 0 || rb < 0) continue;
      if (ra >= RESYNC_RUN && rb >= RESYNC_RUN) {
        if (a.startsWith(b.slice(bi + j, bi + j + RESYNC_RUN), ai + i)) return { a: i, b: j };
      } else if (ra === rb && a.slice(ai + i) === b.slice(bi + j)) {
        return { a: i, b: j };
      }
    }
  }
  return null;
}

/**
 * resync() for the pair, independent of which side asks: the search runs with the two snippets in
 * one fixed order and the result is swapped back, so both sides of one comparison highlight one
 * consistent pair of spans (a tie such as ABABA / BABAB is broken the same way from either side).
 */
function pairedResync(a: string, ai: number, b: string, bi: number): { a: number; b: number } | null {
  if (a < b || (a === b && ai <= bi)) return resync(a, ai, b, bi);
  const step = resync(b, bi, a, ai);
  return step ? { a: step.b, b: step.a } : null;
}

/**
 * Split a snippet into the unchanged prefix, the changed part at the first divergence, and the rest.
 *
 * The changed part is what differs from the other snippet: the characters from the divergence up
 * to where both snippets agree again (a substituted character highlights only itself; text present
 * only on the other side highlights nothing here). When the two sides do not line up again within
 * 64 characters, it runs to the end of the JSON token, never longer than 64 characters. A surrogate
 * pair is never split.
 *
 * `explicitOffset` is where this snippet diverges; `otherOffset` where the other one does. Without
 * offsets the divergence is the end of the common prefix.
 */
export function highlightSnippetAt(
  snippet: string,
  otherSnippet: string,
  explicitOffset?: number | null,
  otherOffset?: number | null
): { prefix: string; changed: string; rest: string } {
  let idx = validOffset(explicitOffset, snippet.length);
  let otherIdx = validOffset(otherOffset, otherSnippet.length);
  if (idx === null) {
    idx = 0;
    const max = Math.min(otherSnippet.length, snippet.length);
    while (idx < max && otherSnippet[idx] === snippet[idx]) idx++;
    otherIdx ??= idx;
  } else if (otherIdx === null && snippet.slice(0, idx) === otherSnippet.slice(0, idx)) {
    // Aligned windows: the other side diverges at the same place.
    otherIdx = idx;
  }
  // A divergence inside a surrogate pair starts at the pair (both sides share the high half).
  if (splitsPair(snippet, idx)) idx--;
  if (otherIdx !== null && splitsPair(otherSnippet, otherIdx)) otherIdx--;

  let end: number;
  const step = otherIdx !== null ? pairedResync(snippet, idx, otherSnippet, otherIdx) : null;
  if (step) {
    end = idx + step.a;
  } else {
    end = idx;
    const limit = Math.min(snippet.length, idx + MAX_CHANGED);
    while (end < limit && !TOKEN_END.test(snippet[end])) end++;
    if (end === idx && idx < snippet.length) end = idx + 1;
  }
  if (splitsPair(snippet, end)) end++;

  return { prefix: snippet.slice(0, idx), changed: snippet.slice(idx, end), rest: snippet.slice(end) };
}
