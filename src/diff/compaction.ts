import type { CompactionEvidenceGap, ProviderKind } from "../types.js";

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
 * - the tools and system prompt are byte-identical (context_changed);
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
 * The caller adds the evidence only it has: the baseline is the proven predecessor and the kept
 * prefix was served from cache (see diagnoseCacheBreak).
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
   * than that was uncached, part of the kept prefix was not served.
   */
  newItemBytes: number;
  /**
   * Anthropic only: the cache_control breakpoints both requests put on the last block of the kept
   * part (the last kept message's last part, else the last system block, else the last tool when
   * there is no system prompt). Null when either request has none there, or the system prompt is a
   * plain string (which cannot carry one, so a breakpoint on a tool would not cover it).
   */
  keptEndBreakpoint: { prev: Record<string, unknown>; curr: Record<string, unknown> } | null;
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
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v)) if (!ignore.has(k)) out[k] = strip(v[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(strip(value)) ?? "";
}

/** Canonical text of what renders in front of the history: tools and the system prompt. */
function contextKey(provider: ProviderKind, obj: Record<string, unknown>, ignore: ReadonlySet<string>): string {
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
  if (provider === "anthropic") parts.system = obj.system ?? null;
  else if (provider === "gemini") parts.system = obj.systemInstruction ?? obj.system_instruction ?? null;
  else {
    parts.instructions = obj.instructions ?? null;
    parts.system = Array.isArray(obj.messages) ? lead(obj.messages) : lead(obj.input);
  }
  return canonical(parts, ignore);
}

/** The ephemeral cache_control breakpoint on an Anthropic block, or null. */
function breakpointOf(block: unknown): Record<string, unknown> | null {
  if (!isRecord(block) || !isRecord(block.cache_control)) return null;
  const cc = block.cache_control;
  return cc.type === undefined || cc.type === "ephemeral" ? cc : null;
}

/** The breakpoint on the last block of an Anthropic request's first `kept` items, tools and system prompt. */
function anthropicKeptEndBreakpoint(obj: Record<string, unknown>, items: unknown[], kept: number): Record<string, unknown> | null {
  if (kept > 0) {
    const last = items[kept - 1];
    const content = isRecord(last) ? last.content : undefined;
    return Array.isArray(content) && content.length > 0 ? breakpointOf(content[content.length - 1]) : null;
  }
  const system = obj.system;
  if (Array.isArray(system) && system.length > 0) return breakpointOf(system[system.length - 1]);
  // A nonempty string system prompt (or any other non-list value) renders after the tools unmarked.
  const noSystem = system === undefined || system === null || system === "" || (Array.isArray(system) && system.length === 0);
  if (!noSystem) return null;
  const tools = obj.tools;
  return Array.isArray(tools) && tools.length > 0 ? breakpointOf(tools[tools.length - 1]) : null;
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
  if (contextKey(provider, prevObj, ignore) !== currContext) gaps.push("context_changed");
  if (prev.length < MIN_PREV_ITEMS) gaps.push("small_history");
  if (replaced < Math.max(MIN_REPLACED, Math.ceil(prev.length / 2))) gaps.push("few_replaced");
  // The summary replaces the history from its first item on; behind kept items it is a later turn (R02).
  if (b !== 0 || !isSummaryItem(curr[0])) gaps.push("no_summary_marker");
  if (currTail.length - 1 > MAX_NEW_ITEMS) gaps.push("too_many_new_items");

  const bytes = (k: string): number => Buffer.byteLength(k, "utf8");
  let keptEndBreakpoint: CompactionShape["keptEndBreakpoint"] = null;
  if (provider === "anthropic") {
    const prevMark = anthropicKeptEndBreakpoint(prevObj, prev, b);
    const currMark = anthropicKeptEndBreakpoint(currObj, curr, b);
    if (prevMark && currMark) keptEndBreakpoint = { prev: prevMark, curr: currMark };
  }
  return {
    messagesBefore: prev.length,
    messagesAfter: curr.length,
    keptMessages: b,
    replacedMessages: replaced,
    gaps,
    keptPrefixBytes: bytes(currContext) + currKeys.slice(0, b).reduce((acc, k) => acc + bytes(k), 0),
    newItemBytes: currTail.reduce((acc, k) => acc + bytes(k), 0),
    keptEndBreakpoint,
  };
}
