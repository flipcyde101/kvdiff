import type { CompactionEvidenceGap, ProviderKind } from "../types.js";
import { comparableMessage, hasBillingLine, systemWithoutBillingLine } from "./anthropic-forms.js";
import { nestsDeeperThan } from "./jsonpath.js";

/**
 * Context compaction detector.
 *
 * Coding agents compact long conversations (Claude Code `/compact` and auto-compact, Codex
 * compaction, Gemini CLI compression): earlier messages are replaced by a summary and the
 * conversation continues. Tools and the system prompt stay identical, so that part of the cache
 * still hits, while the rewritten history has to be cached once more.
 *
 * A compaction keeps a turn out of breaks and losses, so it needs strong evidence. A history change
 * is shaped like a compaction (anything else returns null) when:
 * - the first change is in the conversation history, after zero or more kept items;
 * - the request has fewer conversation items than the previous one, and at least two of the
 *   previous items are gone (an edit of one message is not a compaction);
 * - at most half of the previous items from the first changed one onward still appear.
 * It is confirmed only when, in addition:
 * - the tools and system prompt are byte-identical (context_changed), apart from Claude Code's
 *   billing line in system[0] when both requests carry one and the first item is the rewritten one
 *   (the line follows the first message, see anthropic-forms.ts);
 * - the previous request had at least 4 items and at least half of them, and at least 3, were
 *   replaced (small_history, few_replaced);
 * - the summary is the first conversation item (R02): a Responses `compaction` item (by its type),
 *   or a single text part that opens with an agent's continuation wording (Claude Code's "This
 *   session is being continued from a previous conversation", Codex's "Another language model
 *   started to solve this problem", Gemini CLI's "<state_snapshot>"). The wording in a multipart
 *   message, quoted later in a text, or in any later item (behind kept context, earlier dialogue or
 *   an agent's setup message) is not one, and neither are generic headings ("Summary of the
 *   conversation"): those stay advisory (no_summary_marker);
 * - at most MAX_NEW_ITEMS new items follow it (too_many_new_items).
 * The caller adds the evidence only it has: the baseline is the proven predecessor and the provider's
 * token counts show the kept prefix was served from cache (see diagnoseCacheBreak).
 */

export interface CompactionShape {
  /** Conversation items (messages, Responses input items, Gemini contents) before, system messages excluded. */
  messagesBefore: number;
  messagesAfter: number;
  /** Items in front of the first rewritten one, kept byte-identical. */
  keptMessages: number;
  /** Items of the previous request, from the first rewritten one on, that are gone. */
  replacedMessages: number;
  /** Structural evidence that is missing; empty when the shape alone confirms a compaction. */
  gaps: CompactionEvidenceGap[];
  /**
   * Canonical bytes of the part in front of the rewrite (tools, system prompt, kept items). A token
   * spans at least one byte, so the kept part holds at most this many tokens (R04): a bound, not an
   * estimate of its size.
   */
  keptPrefixBytes: number;
  /**
   * Canonical bytes of this request's items from the first rewritten one on (the summary and what
   * follows it). A token spans at least one byte, so they hold at most this many tokens: when more
   * than that was uncached, part of the kept prefix was not served. Not a bound when
   * opaqueNewContent is set.
   */
  newItemBytes: number;
  /** Items after the first rewritten one (the summary): the next request, restored file reads. */
  followingItems: number;
  /**
   * The new items point at content that is not in the request (a file or image by id or URL, a
   * Responses item reference) or carry it encrypted, so their bytes say nothing about their tokens.
   */
  opaqueNewContent: boolean;
}

const SURVIVOR_LIMIT = 0.5;
const MIN_PREV_ITEMS = 4;
const MIN_REPLACED = 3;
/** New items after the summary: the next prompt, an acknowledgement, restored file reads. */
const MAX_NEW_ITEMS = 8;
/** Agents' own continuation wording (Claude Code, Codex, Gemini CLI), only where a text part opens with it. */
const SUMMARY_ENVELOPE = new RegExp(
  "^\\s*(?:" +
    [
      String.raw`(?:this (?:session|conversation) is being )?continued from (?:a|the) previous (?:conversation|session)`,
      String.raw`another language model started to solve this problem`,
      String.raw`<state_snapshot>`,
    ].join("|") +
    ")",
  "i"
);
function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isSystemRole(msg: unknown): boolean {
  return isRecord(msg) && (msg.role === "system" || msg.role === "developer");
}

/**
 * The item's text when it is exactly one text part: string content, or a content (or Gemini parts)
 * list holding a single text part. Null for anything else, a multipart message included (R02).
 */
function singleText(item: unknown): string | null {
  if (typeof item === "string") return item;
  if (!isRecord(item)) return null;
  const v = item.content !== undefined ? item.content : item.parts !== undefined ? item.parts : item.text;
  if (typeof v === "string") return v;
  if (!Array.isArray(v) || v.length !== 1) return null;
  const p = v[0];
  return isRecord(p) && typeof p.text === "string" ? p.text : null;
}

function isReplyRole(item: unknown): boolean {
  return isRecord(item) && (item.role === "assistant" || item.role === "model");
}

/** The item is an agent's compaction summary: a Responses compaction item, or one text part opening with SUMMARY_ENVELOPE. */
function isSummaryItem(item: unknown): boolean {
  if (isReplyRole(item)) return false;
  if (isRecord(item) && typeof item.type === "string" && /^compaction(?:_summary)?$/.test(item.type)) return true;
  const text = singleText(item);
  return text !== null && SUMMARY_ENVELOPE.test(text);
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
      // No prototype: on a plain object, assigning a "__proto__" key sets the prototype, not a property (N35).
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const k of Object.keys(v)) if (!ignore.has(k)) out[k] = strip(v[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(strip(value)) ?? "";
}

/**
 * Canonical text of what renders in front of the history: tools and the system prompt. With
 * `withoutBilling`, an Anthropic system prompt is read without Claude Code's billing line (see
 * systemWithoutBillingLine).
 */
function contextKey(provider: ProviderKind, obj: Record<string, unknown>, ignore: ReadonlySet<string>, withoutBilling = false): string {
  const lead = (arr: unknown): unknown[] => {
    if (!Array.isArray(arr)) return [];
    const out: unknown[] = [];
    for (const m of arr) {
      if (!isSystemRole(m)) break;
      out.push(m);
    }
    return out;
  };
  const parts: Record<string, unknown> = { tools: obj.tools ?? null };
  if (provider === "anthropic") parts.system = (withoutBilling ? systemWithoutBillingLine(obj.system) : obj.system) ?? null;
  else if (provider === "gemini") parts.system = obj.systemInstruction ?? obj.system_instruction ?? null;
  else {
    parts.instructions = obj.instructions ?? null;
    parts.system = Array.isArray(obj.messages) ? lead(obj.messages) : lead(obj.input);
  }
  return canonical(parts, ignore);
}

/** Keys whose value names content held elsewhere (a file, an image, a stored item) or encrypted. */
const OPAQUE_KEYS: ReadonlySet<string> = new Set([
  "file_id", "fileId", "file_uri", "fileUri", "file_url", "image_url", "url", "uri", "encrypted_content",
]);

/** The value references content outside the request, or carries it encrypted (see opaqueNewContent). */
function hasOpaqueContent(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasOpaqueContent);
  if (!isRecord(value)) return false;
  if (value.type === "item_reference") return true;
  for (const k of Object.keys(value)) {
    const v = value[k];
    // An inline data: URL is in the request, so its bytes still bound its tokens.
    if (OPAQUE_KEYS.has(k) && typeof v === "string" && v.length > 0 && !/^data:/i.test(v)) return true;
    if (hasOpaqueContent(v)) return true;
  }
  return false;
}

export function detectCompaction(
  provider: ProviderKind,
  prevObj: Record<string, unknown> | null,
  currObj: Record<string, unknown> | null
): CompactionShape | null {
  if (!prevObj || !currObj) return null;
  // A body nested too deep to walk shows no compaction (N22).
  if (nestsDeeperThan(prevObj) || nestsDeeperThan(currObj)) return null;
  const prev = conversationItems(provider, prevObj);
  const curr = conversationItems(provider, currObj);
  if (!prev || !curr || prev.length < 2 || curr.length === 0) return null;

  const ignore: ReadonlySet<string> = provider === "anthropic" ? new Set(["cache_control"]) : new Set();
  // Items are compared in their comparable form (a one-part text list reads as its string, see
  // comparableMessage); sizes are measured on the items as sent.
  const comparable = (m: unknown): string => canonical(provider === "anthropic" ? comparableMessage(m) : m, ignore);
  const prevKeys = prev.map(comparable);
  const currKeys = curr.map(comparable);
  const sentKeys = curr.map((m) => canonical(m, ignore));

  let b = 0;
  while (b < prevKeys.length && b < currKeys.length && prevKeys[b] === currKeys[b]) b++;
  // Nothing rewritten (append only), or only the tail was dropped: not a compaction.
  if (b >= prevKeys.length || b >= currKeys.length) return null;
  // A compaction leaves fewer items; the same or a larger count is an edit.
  if (curr.length >= prev.length) return null;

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
  const replaced = prevTail.length - survivors;
  if (replaced < 2) return null;

  const gaps: CompactionEvidenceGap[] = [];
  const currContext = contextKey(provider, currObj, ignore);
  // Claude Code's billing line follows the first message, so it changes with the summary: when both
  // requests carry it and the first item was rewritten, only the rest of the context must match.
  const billingFollowsSummary =
    provider === "anthropic" && b === 0 && hasBillingLine(prevObj.system) && hasBillingLine(currObj.system);
  const contextKept =
    contextKey(provider, prevObj, ignore) === currContext ||
    (billingFollowsSummary && contextKey(provider, prevObj, ignore, true) === contextKey(provider, currObj, ignore, true));
  if (!contextKept) gaps.push("context_changed");
  if (prev.length < MIN_PREV_ITEMS) gaps.push("small_history");
  if (replaced < Math.max(MIN_REPLACED, Math.ceil(prev.length / 2))) gaps.push("few_replaced");
  // The summary replaces the history from its first item on; behind kept items it is a later turn (R02).
  if (b !== 0 || !isSummaryItem(curr[0])) gaps.push("no_summary_marker");
  if (currTail.length - 1 > MAX_NEW_ITEMS) gaps.push("too_many_new_items");

  const bytes = (k: string): number => Buffer.byteLength(k, "utf8");
  return {
    messagesBefore: prev.length,
    messagesAfter: curr.length,
    keptMessages: b,
    replacedMessages: replaced,
    gaps,
    keptPrefixBytes: bytes(currContext) + sentKeys.slice(0, b).reduce((acc, k) => acc + bytes(k), 0),
    newItemBytes: sentKeys.slice(b).reduce((acc, k) => acc + bytes(k), 0),
    followingItems: currTail.length - 1,
    opaqueNewContent: hasOpaqueContent(curr.slice(b)),
  };
}
