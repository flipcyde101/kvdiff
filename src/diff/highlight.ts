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
  const prefix = snippet.slice(0, idx);
  const changed = snippet.slice(idx, Math.min(snippet.length, idx + 24));
  const rest = snippet.slice(Math.min(snippet.length, idx + 24));
  return { prefix, changed, rest };
}
