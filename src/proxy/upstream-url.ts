/**
 * Neon V03: an upstream base URL must be an http or https URL with a host. A blank value (an unset
 * `--upstream-local "$LOCAL_URL"`) used to count as no upstream, so OpenAI-compatible traffic meant
 * for a local server, prompts and auth headers included, went to https://api.openai.com; a
 * malformed one started a listener that failed every request. Returns the value unchanged, or
 * throws an Error naming `source` (the flag or environment variable it came from).
 */
export function validateUpstreamUrl(source: string, raw: string): string {
  let url: URL | null = null;
  if (raw.trim() !== "") {
    try {
      url = new URL(raw);
    } catch {
      url = null;
    }
  }
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "") {
    throw new Error(`Invalid ${source} "${raw}": expected an http or https URL with a host, such as http://127.0.0.1:8080`);
  }
  return raw;
}
