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
 * - the first new item is an agent's own continuation structure (R02): a Responses `compaction`
 *   item (by its type), or a text part that opens with an agent's continuation wording (Claude
 *   Code's "This session is being continued from a previous conversation", Codex's "Another
 *   language model started to solve this problem", Gemini CLI's "<state_snapshot>"). The wording
 *   quoted later in a message, and generic headings ("Summary of the conversation", "summary of my
 *   work"), are not one: those stay advisory (no_summary_marker);
 * - the summary opens the conversation: every kept item in front of it is context a known agent
 *   re-sends (Codex's `<environment_context>` and `<user_instructions>`, a `<system-reminder>`,
 *   Gemini CLI's setup message and the short acknowledgement right after it), never earlier
 *   dialogue or an arbitrary XML-style message, so a summary typed as a later turn after a rewind
 *   is not one (no_summary_marker);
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
  /** Bytes of the replacement item (the first new one) and of every new item from it on. */
  summaryBytes: number;
  rewrittenBytes: number;
  /**
   * Canonical bytes of the current request's cacheable content (tools, system prompt, every item)
   * and of the part in front of the rewrite (tools, system prompt, kept items). Their ratio
   * estimates the kept prefix's share of the prompt; raw request bytes (whitespace, options outside
   * the prompt) never enter it (R04).
   */
  contentBytes: number;
  keptPrefixBytes: number;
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
/** Kept context a known agent re-sends in front of a summary (Codex envelopes, reminders, Gemini CLI's setup). */
const CONTEXT_ENVELOPE = /^\s*(?:<(?:environment_context|user_instructions|system-reminder)>|This is the Gemini CLI\b)/;
/** Gemini CLI's setup message, the only kept message an acknowledgement may follow. */
const GEMINI_SETUP = /^\s*This is the Gemini CLI\b/;
/** A short acknowledgement after a kept setup message ("Got it. Thanks for the context!"). */
const MAX_ACK_CHARS = 300;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isSystemRole(msg: unknown): boolean {
  return isRecord(msg) && (msg.role === "system" || msg.role === "developer");
}

/** The text parts an item carries (string content, or each text part), for marker checks. */
function itemTexts(item: unknown): string[] {
  if (typeof item === "string") return [item];
  if (!isRecord(item)) return [];
  const parts = (v: unknown): string[] => {
    if (typeof v === "string") return [v];
    if (!Array.isArray(v)) return [];
    return v
      .map((p) => (typeof p === "string" ? p : isRecord(p) && typeof p.text === "string" ? p.text : ""))
      .filter((t) => t.length > 0);
  };
  if (item.content !== undefined) return parts(item.content);
  if (item.parts !== undefined) return parts(item.parts);
  return typeof item.text === "string" ? [item.text] : [];
}

function itemText(item: unknown): string {
  return itemTexts(item).join("\n");
}

function isReplyRole(item: unknown): boolean {
  return isRecord(item) && (item.role === "assistant" || item.role === "model");
}

/** The item is an agent's compaction summary: a Responses compaction item, or a text part opening with SUMMARY_ENVELOPE. */
function isSummaryItem(item: unknown): boolean {
  if (isReplyRole(item)) return false;
  if (isRecord(item) && typeof item.type === "string" && /^compaction(?:_summary)?$/.test(item.type)) return true;
  return itemTexts(item).some((t) => SUMMARY_ENVELOPE.test(t));
}

/**
 * The kept items are only context an agent re-sends in front of its summary: envelopes, each
 * optionally followed by a short acknowledgement. Earlier dialogue (a real task, a reply, a tool
 * call) means the "summary" is a later turn of the same conversation, not its replacement.
 */
function keptContextOnly(kept: unknown[]): boolean {
  for (let i = 0; i < kept.length; i++) {
    const item = kept[i];
    if (isRecord(item) && item.type !== undefined && item.type !== "message") return false;
    if (isReplyRole(item)) {
      const ack = i > 0 && GEMINI_SETUP.test(itemText(kept[i - 1])) && itemText(item).length <= MAX_ACK_CHARS;
      if (!ack) return false;
      continue;
    }
    if (!CONTEXT_ENVELOPE.test(itemText(item))) return false;
  }
  return true;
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
  if (!isSummaryItem(curr[b]) || !keptContextOnly(curr.slice(0, b))) gaps.push("no_summary_marker");
  if (currTail.length - 1 > MAX_NEW_ITEMS) gaps.push("too_many_new_items");

  const bytes = (k: string): number => Buffer.byteLength(k, "utf8");
  const keptPrefixBytes = bytes(currContext) + currKeys.slice(0, b).reduce((acc, k) => acc + bytes(k), 0);
  return {
    messagesBefore: prev.length,
    messagesAfter: curr.length,
    keptMessages: b,
    replacedMessages: replaced,
    gaps,
    summaryBytes: bytes(currTail[0]),
    rewrittenBytes: currTail.reduce((acc, k) => acc + bytes(k), 0),
    keptPrefixBytes,
    contentBytes: keptPrefixBytes + currTail.reduce((acc, k) => acc + bytes(k), 0),
  };
}
