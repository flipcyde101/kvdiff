import type { CompactionEvidenceGap, ProviderKind } from "../types.js";
import { comparableMessage, hasBillingLine, listWithoutBreakpoints, messageWithoutBreakpoints, systemWithoutBillingLine } from "./anthropic-forms.js";
import { geminiSystemInstruction, nestsDeeperThan } from "./jsonpath.js";
import { responsesConversation } from "./thread.js";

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
   * Canonical bytes of the part in front of the rewrite (tools, system prompt, kept items), without
   * the provider's breakpoint markers (and nothing else, R04). Not itself a token bound: see
   * keptTokenBound.
   */
  keptPrefixBytes: number;
  /**
   * An upper bound of the kept part's prompt tokens from its bytes: a token spans at least one byte,
   * plus the hidden framing a provider renders around tool definitions. 0 when nothing is kept in
   * front of the rewrite (no tools, system prompt, instructions, MCP servers, server-side prompt,
   * output schema or kept items), which confirms nothing. Null when the kept part holds content its bytes do not bound (server-defined tools, MCP
   * servers, a stored prompt or context cache, file references, inline media or documents, a
   * structured-output schema, OpenAI Chat's legacy functions or web search options), R06, Neon S03.
   */
  keptTokenBound: number | null;
  /**
   * Canonical bytes of this request's items from the first rewritten one on (the summary and what
   * follows it). A token spans at least one byte, so they hold at most this many tokens. With
   * keptTokenBound it bounds the whole prompt: a measured prompt above the sum contradicts the
   * request's sizes, and nothing is confirmed (Astra R04). Not a bound when opaqueNewContent is set.
   */
  newItemBytes: number;
  /** Items after the first rewritten one (the summary): the next request, restored file reads. */
  followingItems: number;
  /**
   * The new items point at content that is not in the request (a file or image by id or URL, a
   * Responses item reference), carry it encrypted, or carry media or a document inline (rendered by
   * pages or pixels, not bytes: R12), so their bytes say nothing about their tokens.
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

/** Canonical text of a value (breakpoints are removed by the caller, where the provider defines them). */
function canonical(value: unknown): string {
  return JSON.stringify(value) ?? "";
}

/** An absent, null, empty-string or empty-list value: nothing is rendered for it. */
function isBlank(v: unknown): boolean {
  return v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
}

/** The leading system and developer messages of a Chat or Responses list. */
function leadSystem(arr: unknown): unknown[] {
  if (!Array.isArray(arr)) return [];
  const out: unknown[] = [];
  for (const m of arr) {
    if (!isSystemRole(m)) break;
    out.push(m);
  }
  return out;
}

const GEMINI_SCHEMA_KEYS = ["responseSchema", "response_schema", "responseJsonSchema", "response_json_schema"] as const;

/**
 * The structured-output schemas a request sends, which the provider renders into the prompt: an
 * Anthropic output_format or output_config.format, an OpenAI response_format or Responses
 * text.format other than plain text, a Gemini generationConfig response schema. Settings beside
 * them (output_config.effort, text.verbosity, temperature) are not prompt content, and an explicit
 * null is no schema (Astra B9-01, Neon S03).
 */
function outputSchemas(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const present = (v: unknown): boolean => v !== undefined && v !== null;
  const rf = obj.response_format;
  if (isRecord(rf) && present(rf.type) && rf.type !== "text") out.response_format = rf;
  const text = obj.text;
  if (isRecord(text) && isRecord(text.format) && text.format.type !== "text") out.text_format = text.format;
  if (present(obj.output_format)) out.output_format = obj.output_format;
  const oc = obj.output_config;
  if (isRecord(oc) && present(oc.format)) out.output_config_format = oc.format;
  // Both spellings of the container are read: a camelCase one without a schema must not hide a
  // snake_case one's (Neon T13). A key both carry is kept twice, the snake_case one under its path.
  for (const [container, gc] of [["generationConfig", obj.generationConfig], ["generation_config", obj.generation_config]] as const) {
    if (!isRecord(gc)) continue;
    for (const k of GEMINI_SCHEMA_KEYS) if (present(gc[k])) out[k in out ? `${container}.${k}` : k] = gc[k];
  }
  return out;
}

/**
 * The parts of a request rendered in front of the history: tools and the system prompt, plus what
 * can hold more of it server-side (Anthropic MCP servers, an OpenAI stored prompt, a Gemini context
 * cache), OpenAI Chat's legacy functions and web search options, and a structured-output schema,
 * each only when sent (Neon S03). With `withoutBilling`, an Anthropic system prompt is read without
 * Claude Code's billing line (see systemWithoutBillingLine).
 */
function contextParts(provider: ProviderKind, obj: Record<string, unknown>, withoutBilling = false): Record<string, unknown> {
  const parts: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  if (provider === "anthropic") {
    parts.tools = listWithoutBreakpoints(obj.tools) ?? null;
    parts.system = listWithoutBreakpoints(withoutBilling ? systemWithoutBillingLine(obj.system) : obj.system) ?? null;
    if (obj.mcp_servers !== undefined) parts.mcp_servers = obj.mcp_servers;
  } else if (provider === "gemini") {
    parts.tools = obj.tools ?? null;
    parts.system = geminiSystemInstruction(obj) ?? null;
    // An empty camelCase cache must not hide a snake_case one (Neon T13): a blank spelling yields to
    // the other, and two named caches are both kept.
    const camel = obj.cachedContent;
    const snake = obj.cached_content;
    const cached = isBlank(camel) && !isBlank(snake) ? snake : (camel ?? snake);
    if (cached !== undefined) parts.cachedContent = cached;
    if (!isBlank(camel) && !isBlank(snake)) parts.cached_content = snake;
  } else {
    parts.tools = obj.tools ?? null;
    parts.instructions = obj.instructions ?? null;
    parts.system = Array.isArray(obj.messages) ? leadSystem(obj.messages) : leadSystem(obj.input);
    if (obj.prompt !== undefined) parts.prompt = obj.prompt;
    // A Responses server conversation: items the provider reads before the input (Neon U14), read
    // as the fingerprint reads it, so an equivalent spelling is no context change (Neon V12, B12-01).
    const conversation = responsesConversation(obj.conversation);
    if (conversation !== undefined) parts.conversation = conversation;
    if (obj.functions !== undefined) parts.functions = obj.functions;
    if (obj.web_search_options !== undefined) parts.web_search_options = obj.web_search_options;
  }
  const schemas = outputSchemas(obj);
  if (Object.keys(schemas).length > 0) parts.outputSchemas = schemas;
  return parts;
}

/** Canonical text of what renders in front of the history (see contextParts). */
function contextKey(provider: ProviderKind, obj: Record<string, unknown>, withoutBilling = false): string {
  return canonical(contextParts(provider, obj, withoutBilling));
}

/** Nothing renders in front of the history: the kept part is empty and its token bound is 0. */
function contextEmpty(parts: Record<string, unknown>): boolean {
  return Object.keys(parts).every((k) => isBlank(parts[k]));
}

/** Keys whose value names content held elsewhere (a file, an image, a stored item) or encrypted. */
const OPAQUE_KEYS: ReadonlySet<string> = new Set([
  "file_id", "fileId", "file_uri", "fileUri", "file_url", "image_url", "url", "uri", "encrypted_content", "file_data",
  // Gemini's encrypted reasoning state, rendered at a size its bytes do not show (Neon S13).
  "thoughtSignature", "thought_signature",
]);
/**
 * Content parts a provider renders by pages, pixels or samples rather than by their bytes (R12):
 * images, documents, files and audio, inline or not.
 */
const MEDIA_TYPES: ReadonlySet<string> = new Set([
  "image", "document", "file", "audio", "video", "image_url", "input_image", "input_file", "input_audio", "input_video",
  // Encrypted reasoning and a generated image, carried as opaque data (Neon S13).
  "redacted_thinking", "image_generation_call",
]);
/** Gemini parts that carry media or a file. */
const MEDIA_KEYS: ReadonlySet<string> = new Set(["inlineData", "inline_data", "fileData", "file_data"]);

/** Keys that hold a JSON Schema: application text the provider renders by its bytes (Astra B10-02). */
const SCHEMA_KEYS: ReadonlySet<string> = new Set(["input_schema", "parameters", "parametersJsonSchema", "parameters_json_schema"]);

/**
 * Application data inside a content object: a tool's schema or input examples (Anthropic
 * `input_examples`), a tool call's arguments (Anthropic `tool_use`/`server_tool_use` input, Gemini
 * `functionCall.args`; OpenAI's arguments are a string), or a function's result (Gemini
 * `functionResponse.response`, Astra B10-02 round 11). Its keys are the application's, so a property
 * named `audio` or `url` there is plain text.
 */
function isApplicationData(parent: Record<string, unknown>, key: string, parentKey: string | null): boolean {
  if (SCHEMA_KEYS.has(key) || key === "input_examples") return true;
  if (key === "input" && (parent.type === "tool_use" || parent.type === "server_tool_use")) return true;
  if (key === "response" && (parentKey === "functionResponse" || parentKey === "function_response")) return true;
  return key === "args" && (parentKey === "functionCall" || parentKey === "function_call");
}

/**
 * The value references content outside the request, carries it encrypted, or carries media or a
 * document (inline data: URLs and base64 included: their bytes do not bound their tokens, R12).
 * Recognized where providers put it, never inside a schema or a tool call's arguments (Astra B10-02).
 */
function hasOpaqueContent(value: unknown, parentKey: string | null = null): boolean {
  if (Array.isArray(value)) return value.some((v) => hasOpaqueContent(v, parentKey));
  if (!isRecord(value)) return false;
  if (value.type === "item_reference") return true;
  if (typeof value.type === "string" && MEDIA_TYPES.has(value.type)) return true;
  for (const k of Object.keys(value)) {
    const v = value[k];
    if (isApplicationData(value, k, parentKey)) continue;
    if (MEDIA_KEYS.has(k) && v !== undefined && v !== null) return true;
    // An OpenAI Chat assistant's audio, held by the server by id (Neon S13): on the message itself.
    if (k === "audio" && isRecord(v) && value.role === "assistant") return true;
    if (OPAQUE_KEYS.has(k) && typeof v === "string" && v.length > 0) return true;
    if (hasOpaqueContent(v, k)) return true;
  }
  return false;
}

/**
 * A tool the provider defines and expands itself (Anthropic `bash_20250124`, OpenAI `web_search`,
 * Gemini `googleSearch`): its definition's tokens are not in the request (R06).
 */
function isServerTool(provider: ProviderKind, tool: unknown): boolean {
  if (!isRecord(tool)) return true;
  if (provider === "anthropic") return tool.type !== undefined && tool.type !== "custom";
  if (provider === "gemini") return Object.keys(tool).some((k) => k !== "functionDeclarations" && k !== "function_declarations");
  return tool.type !== "function" && tool.type !== "custom";
}

/**
 * Hidden tokens a provider renders around tool definitions (Anthropic's tool-use system prompt is
 * a few hundred tokens; OpenAI and Gemini render a similar header), generously: the bytes of the
 * definitions bound their own text, not this framing.
 */
const TOOL_FRAMING_TOKENS = 1_000;
const TOOL_FRAMING_PER_TOOL = 64;

/** Tool definitions in a request, Gemini's function declarations counted one by one. */
function toolCount(provider: ProviderKind, tools: unknown): number {
  if (!Array.isArray(tools)) return 0;
  if (provider !== "gemini") return tools.length;
  let n = 0;
  for (const t of tools) {
    if (!isRecord(t)) continue;
    for (const list of [t.functionDeclarations, t.function_declarations]) if (Array.isArray(list)) n += list.length;
  }
  return n;
}

/**
 * The kept part's token bound (see CompactionShape.keptTokenBound): its bytes plus tool framing, or
 * null when part of it is not bounded by its bytes.
 */
function keptTokenBound(
  provider: ProviderKind,
  parts: Record<string, unknown>,
  keptItems: unknown[],
  keptBytes: number
): number | null {
  const tools = Array.isArray(parts.tools) ? parts.tools : [];
  if (tools.some((t) => isServerTool(provider, t))) return null;
  if (!isBlank(parts.mcp_servers) || !isBlank(parts.prompt) || !isBlank(parts.cachedContent) || !isBlank(parts.conversation)) return null;
  // Rendered by the provider at a size their bytes do not bound (Neon S03): a structured-output
  // schema, Chat's legacy functions (with their own hidden framing) and web search options.
  if (parts.outputSchemas !== undefined || !isBlank(parts.functions) || (parts.web_search_options !== undefined && parts.web_search_options !== null)) return null;
  if (hasOpaqueContent(parts.tools) || hasOpaqueContent(parts.system) || hasOpaqueContent(parts.instructions) || hasOpaqueContent(keptItems)) return null;
  const n = toolCount(provider, parts.tools);
  return keptBytes + (n > 0 ? TOOL_FRAMING_TOKENS + n * TOOL_FRAMING_PER_TOOL : 0);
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

  // Items are compared in their comparable form (a one-part text list reads as its string, see
  // comparableMessage); sizes are measured on the items as sent. Anthropic breakpoints are removed
  // where they are defined, and only there (R04, T01).
  const anthropic = provider === "anthropic";
  const comparable = (m: unknown): string => canonical(anthropic ? messageWithoutBreakpoints(comparableMessage(m)) : m);
  const prevKeys = prev.map(comparable);
  const currKeys = curr.map(comparable);
  const sentKeys = curr.map((m) => canonical(anthropic ? messageWithoutBreakpoints(m) : m));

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
  const currParts = contextParts(provider, currObj);
  const currContext = canonical(currParts);
  // Claude Code's billing line follows the first message, so it changes with the summary: when both
  // requests carry it and the first item was rewritten, only the rest of the context must match.
  const billingFollowsSummary = anthropic && b === 0 && hasBillingLine(prevObj.system) && hasBillingLine(currObj.system);
  const contextKept =
    contextKey(provider, prevObj) === currContext ||
    (billingFollowsSummary && contextKey(provider, prevObj, true) === contextKey(provider, currObj, true));
  if (!contextKept) gaps.push("context_changed");
  if (prev.length < MIN_PREV_ITEMS) gaps.push("small_history");
  if (replaced < Math.max(MIN_REPLACED, Math.ceil(prev.length / 2))) gaps.push("few_replaced");
  // The summary replaces the history from its first item on; behind kept items it is a later turn (R02).
  if (b !== 0 || !isSummaryItem(curr[0])) gaps.push("no_summary_marker");
  if (currTail.length - 1 > MAX_NEW_ITEMS) gaps.push("too_many_new_items");

  const bytes = (k: string): number => Buffer.byteLength(k, "utf8");
  const keptItems = curr.slice(0, b);
  // When only the billing line made the contexts differ, it changed with the summary and keeps no
  // cached bytes: without it, a request with nothing else in front keeps nothing (Neon T13).
  const keptParts = billingFollowsSummary && contextKey(provider, prevObj) !== currContext ? contextParts(provider, currObj, true) : currParts;
  const empty = b === 0 && contextEmpty(keptParts);
  const keptPrefixBytes = bytes(currContext) + sentKeys.slice(0, b).reduce((acc, k) => acc + bytes(k), 0);
  return {
    messagesBefore: prev.length,
    messagesAfter: curr.length,
    keptMessages: b,
    replacedMessages: replaced,
    gaps,
    keptPrefixBytes,
    keptTokenBound: empty ? 0 : keptTokenBound(provider, currParts, keptItems, keptPrefixBytes),
    newItemBytes: sentKeys.slice(b).reduce((acc, k) => acc + bytes(k), 0),
    followingItems: currTail.length - 1,
    opaqueNewContent: hasOpaqueContent(curr.slice(b)),
  };
}
