import type { ProviderKind } from "../types.js";

/**
 * Context compaction detector.
 *
 * Coding agents compact long conversations (Claude Code `/compact` and auto-compact, Codex
 * compaction, Gemini CLI compression): earlier messages are replaced by a summary and the
 * conversation continues. Tools and the system prompt stay identical, so that part of the cache
 * still hits, while the rewritten history has to be cached once more.
 *
 * The rule is structural, so it does not depend on any agent's wording:
 * 1. The first change is in the conversation history (tools and system prompt are byte-identical;
 *    the caller checks this from the section break).
 * 2. The previous request had at least two conversation items.
 * 3. The earlier items were replaced, not edited: at most half of the previous items from the
 *    first changed one onward still appear in the new request.
 * 4. The history shrank: fewer items, or fewer bytes from the first changed item onward.
 * 5. The new history starts with the replacement: the first conversation item changed, or the
 *    first new item reads like a summary (the only wording check, for agents such as Codex that
 *    keep their context items in front of the summary).
 *
 * An in-place edit (same count, the rest unchanged) and a rewind (the tail dropped behind kept
 * messages, then a new prompt) fail rule 3 or 5 and stay HISTORY_MUTATED.
 */

export interface CompactionShape {
  /** Conversation items (messages, Responses input items, Gemini contents) before, system messages excluded. */
  messagesBefore: number;
  messagesAfter: number;
  /** Items in front of the first rewritten one, kept byte-identical. */
  keptMessages: number;
  /** Items of the previous request, from the first rewritten one on, that are gone. */
  replacedMessages: number;
}

const SURVIVOR_LIMIT = 0.5;
const SUMMARY_WORDING =
  /\bsummar(?:y|ies|ized|ised|ize|ise)\b|\bcompact(?:ed|ion)?\b|continued from (?:a|the) previous|previous conversation|<state_snapshot>|\bcondensed\b/i;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isSystemRole(msg: unknown): boolean {
  return isRecord(msg) && (msg.role === "system" || msg.role === "developer");
}

/** Conversation items in render order, without leading system messages; null when there is no history list. */
function conversationItems(provider: ProviderKind, obj: Record<string, unknown>): unknown[] | null {
  const skipSystem = (arr: unknown[]): unknown[] => {
    let i = 0;
    while (i < arr.length && isSystemRole(arr[i])) i++;
    return arr.slice(i);
  };
  if (provider === "anthropic") return Array.isArray(obj.messages) ? obj.messages : null;
  if (provider === "gemini") return Array.isArray(obj.contents) ? obj.contents : null;
  if (Array.isArray(obj.messages)) return skipSystem(obj.messages);
  // Responses API: with previous_response_id the server holds the history, so the body has none to compare.
  if (typeof obj.previous_response_id === "string") return null;
  if (Array.isArray(obj.input)) return skipSystem(obj.input);
  return null;
}

/** Canonical text of an item, with keys that do not change the cached prefix removed. */
function canonical(value: unknown, ignore: ReadonlySet<string>): string {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (isRecord(v)) {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v)) if (!ignore.has(k)) out[k] = strip(v[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(strip(value)) ?? "";
}

export function detectCompaction(
  provider: ProviderKind,
  prevObj: Record<string, unknown> | null,
  currObj: Record<string, unknown> | null
): CompactionShape | null {
  if (!prevObj || !currObj) return null;
  const prev = conversationItems(provider, prevObj);
  const curr = conversationItems(provider, currObj);
  if (!prev || !curr || prev.length < 2 || curr.length === 0) return null;

  const ignore: ReadonlySet<string> = provider === "anthropic" ? new Set(["cache_control"]) : new Set();
  const prevKeys = prev.map((m) => canonical(m, ignore));
  const currKeys = curr.map((m) => canonical(m, ignore));

  let b = 0;
  while (b < prevKeys.length && b < currKeys.length && prevKeys[b] === currKeys[b]) b++;
  // Nothing rewritten (append only), or only the tail was dropped: not a compaction.
  if (b >= prevKeys.length || b >= currKeys.length) return null;

  const prevTail = prevKeys.slice(b);
  const currTail = currKeys.slice(b);
  const pool = new Map<string, number>();
  for (const k of currTail) pool.set(k, (pool.get(k) ?? 0) + 1);
  let survivors = 0;
  for (const k of prevTail) {
    const n = pool.get(k) ?? 0;
    if (n > 0) {
      survivors++;
      pool.set(k, n - 1);
    }
  }
  if (survivors / prevTail.length > SURVIVOR_LIMIT) return null;

  const bytes = (keys: string[]): number => keys.reduce((acc, k) => acc + Buffer.byteLength(k, "utf8"), 0);
  const shrank = curr.length < prev.length || bytes(currTail) < bytes(prevTail);
  if (!shrank) return null;

  const startsWithReplacement = b === 0 || currTail.slice(0, 2).some((k) => SUMMARY_WORDING.test(k));
  if (!startsWithReplacement) return null;

  return {
    messagesBefore: prev.length,
    messagesAfter: curr.length,
    keptMessages: b,
    replacedMessages: prevTail.length - survivors,
  };
}
