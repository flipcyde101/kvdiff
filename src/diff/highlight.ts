/** Characters that end a JSON token: quotes, structure, separators and whitespace. */
const TOKEN_END = /["',:{}[\]\s\\]/;
const MAX_CHANGED = 64;

/**
 * Split a snippet into the unchanged prefix, the changed token at the first divergence, and the rest.
 *
 * The changed part runs from the divergence to the end of the JSON token it sits in, so a renamed
 * tool highlights the whole new name and a changed digit highlights only that digit. It is never
 * empty when the snippet has text at the divergence, and never longer than 64 characters.
 */
export function highlightSnippetAt(
  snippet: string,
  otherSnippet: string,
  explicitOffset?: number | null
): { prefix: string; changed: string; rest: string } {
  let idx: number;
  if (typeof explicitOffset === "number" && Number.isFinite(explicitOffset) && explicitOffset >= 0) {
    idx = Math.min(explicitOffset, snippet.length);
  } else {
    idx = 0;
    const max = Math.min(otherSnippet.length, snippet.length);
    while (idx < max && otherSnippet[idx] === snippet[idx]) idx++;
  }

  let end = idx;
  const limit = Math.min(snippet.length, idx + MAX_CHANGED);
  while (end < limit && !TOKEN_END.test(snippet[end])) end++;
  if (end === idx && idx < snippet.length) end = idx + 1;

  return { prefix: snippet.slice(0, idx), changed: snippet.slice(idx, end), rest: snippet.slice(end) };
}
