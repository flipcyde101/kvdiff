import type { ProviderKind } from "../types.js";
import {
  applyEdits,
  findMember,
  hasDuplicateKeys,
  isArrayAt,
  isObjectAt,
  isStringAt,
  readArray,
  readObject,
  readString,
  skipWs,
  stringUnitOffsets,
  type ByteEdit,
  type JsonArraySpans,
  type JsonObjectSpans,
  type JsonSpan,
} from "./json-spans.js";

/*
 * Request healing is LOSSLESS by construction: it never re-serializes a request.
 * `--heal` only permutes the original bytes of whole tool definitions inside the
 * `tools` array (and Gemini `functionDeclarations`). Schema key order, number
 * spellings (`1.0`, `1e2`, integers beyond 2^53), string escapes and whitespace are
 * forwarded exactly as the client sent them, and every byte outside the edited spans
 * is copied verbatim. Recursive schema-key sorting was removed on purpose: it could
 * change valid JSON values (see review finding H2) and is not offered.
 */

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortKeyOf(buf: Buffer, span: JsonSpan): string {
  if (!isObjectAt(buf, span)) return "";
  const obj = readObject(buf, span.start);
  const name = findMember(obj, "name");
  if (name) {
    const s = readString(buf, name.value);
    if (s !== undefined) return s;
  }
  const fn = findMember(obj, "function");
  if (fn && isObjectAt(buf, fn.value)) {
    const fnName = findMember(readObject(buf, fn.value.start), "name");
    if (fnName) {
      const s = readString(buf, fnName.value);
      if (s !== undefined) return s;
    }
  }
  return "";
}

/** Stable sort of element indexes by tool name. */
function sortedOrder(keys: string[], indexes: number[]): number[] {
  return [...indexes].sort((a, b) => compareCodeUnit(keys[a], keys[b]) || a - b);
}

/**
 * Rebuilds an array with its elements permuted: separators and whitespace stay in their
 * original slots, and each element keeps its original bytes unless `replacement` has it.
 */
function permuteArray(
  buf: Buffer,
  arr: JsonArraySpans,
  order: number[],
  replacement: Map<number, Buffer> = new Map()
): Buffer {
  const els = arr.elements;
  const parts: Buffer[] = [buf.subarray(arr.start, els[0].start)];
  for (let slot = 0; slot < els.length; slot++) {
    const src = order[slot];
    parts.push(replacement.get(src) ?? buf.subarray(els[src].start, els[src].end));
    const gapEnd = slot + 1 < els.length ? els[slot + 1].start : arr.end;
    parts.push(buf.subarray(els[slot].end, gapEnd));
  }
  return Buffer.concat(parts);
}

function isIdentity(order: number[]): boolean {
  return order.every((v, i) => v === i);
}

function isWsByte(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

/** Object bytes with member `idx` removed, keeping the remaining members' bytes untouched. */
function withoutMember(buf: Buffer, obj: JsonObjectSpans, idx: number): Buffer {
  const m = obj.members[idx];
  if (obj.members.length === 1) {
    return Buffer.concat([buf.subarray(obj.start, m.keyStart), buf.subarray(m.value.end, obj.end)]);
  }
  if (idx > 0) {
    const prev = obj.members[idx - 1];
    return Buffer.concat([buf.subarray(obj.start, prev.value.end), buf.subarray(m.value.end, obj.end)]);
  }
  const next = obj.members[1];
  return Buffer.concat([buf.subarray(obj.start, m.keyStart), buf.subarray(next.keyStart, obj.end)]);
}

/** Object bytes with `memberBytes` appended as the last member, reusing the object's own indentation. */
function withMemberAppended(buf: Buffer, obj: JsonObjectSpans, memberBytes: Buffer): Buffer {
  if (obj.members.length === 0) {
    return Buffer.concat([buf.subarray(obj.start, obj.start + 1), memberBytes, buf.subarray(obj.start + 1, obj.end)]);
  }
  const last = obj.members[obj.members.length - 1];
  let wsStart = last.keyStart;
  while (wsStart > obj.start + 1 && isWsByte(buf[wsStart - 1])) wsStart--;
  return Buffer.concat([
    buf.subarray(obj.start, last.value.end),
    Buffer.from(",", "utf8"),
    buf.subarray(wsStart, last.keyStart),
    memberBytes,
    buf.subarray(last.value.end, obj.end),
  ]);
}

/**
 * Anthropic tools: partition at every `cache_control` breakpoint so mid-list breakpoints
 * stay in place, sort within each segment, and keep each segment's breakpoint on the
 * segment's LAST position after sorting. When the breakpoint tool moves, its original
 * `"cache_control": ...` member bytes are cut out and appended to the new last tool.
 */
function reorderAnthropicTools(buf: Buffer, arr: JsonArraySpans): Buffer | null {
  const els = arr.elements;
  const keys = els.map((el) => sortKeyOf(buf, el));
  const objects = els.map((el) => (isObjectAt(buf, el) ? readObject(buf, el.start) : null));
  const ccIndex = objects.map((obj) => {
    if (!obj) return -1;
    findMember(obj, "cache_control"); // throws on duplicates
    return obj.members.findIndex((m) => m.key === "cache_control");
  });

  const order: number[] = [];
  const replacement = new Map<number, Buffer>();
  let segment: number[] = [];
  const flush = (breakpoint: number | null): void => {
    let sorted = sortedOrder(keys, segment);
    if (breakpoint !== null) {
      const newLast = sorted[sorted.length - 1];
      if (newLast !== breakpoint) {
        const target = objects[newLast];
        const source = objects[breakpoint]!;
        if (!target) {
          sorted = segment; // cannot carry the breakpoint onto a non-object; keep this segment as sent
        } else {
          const member = source.members[ccIndex[breakpoint]];
          replacement.set(breakpoint, withoutMember(buf, source, ccIndex[breakpoint]));
          replacement.set(newLast, withMemberAppended(buf, target, buf.subarray(member.keyStart, member.value.end)));
        }
      }
    }
    order.push(...sorted);
    segment = [];
  };

  for (let i = 0; i < els.length; i++) {
    segment.push(i);
    if (ccIndex[i] >= 0) flush(i);
  }
  if (segment.length > 0) flush(null);

  if (isIdentity(order)) return null;
  return permuteArray(buf, arr, order, replacement);
}

function reorderPlain(buf: Buffer, arr: JsonArraySpans): Buffer | null {
  const keys = arr.elements.map((el) => sortKeyOf(buf, el));
  const order = sortedOrder(
    keys,
    arr.elements.map((_, i) => i)
  );
  if (isIdentity(order)) return null;
  return permuteArray(buf, arr, order);
}

/**
 * `prompt_cache_key` is accepted only by OpenAI Chat Completions and the Responses API.
 * Other OpenAI routes (embeddings, legacy completions, files, ...) must never receive it.
 */
export function acceptsPromptCacheKey(provider: ProviderKind, pathname: string): boolean {
  if (provider !== "openai") return false;
  const clean = pathname.replace(/\/+$/, "");
  return /(?:^|\/)(?:chat\/completions|responses)$/i.test(clean);
}

/**
 * The generation operation a request was recognized as, from its provider route. Each operation
 * has one request shape kvdiff knows how to heal; a body that does not have it is never changed.
 * - `anthropic.messages` (`/v1/messages`): `messages` array
 * - `openai.chat` (`chat/completions`): `messages` array
 * - `openai.responses` (`responses`): `input` string or array
 * - `openai.completions` (legacy `completions`) and `llamacpp.completion` (`/completion`): no
 *   supported healing (no tool list, no prompt_cache_key); always forwarded unchanged
 * - `gemini.generateContent` (`:generateContent` / `:streamGenerateContent`): `contents` array
 */
export type HealOperation =
  | "anthropic.messages"
  | "openai.chat"
  | "openai.responses"
  | "openai.completions"
  | "llamacpp.completion"
  | "gemini.generateContent";

/** Operation for a provider generation route (already matched as a generation endpoint), or null. */
export function healOperationForRoute(provider: ProviderKind, generationPath: string): HealOperation | null {
  const clean = generationPath.replace(/\/+$/, "");
  if (provider === "anthropic") return /^\/v1\/messages$/.test(clean) ? "anthropic.messages" : null;
  if (provider === "gemini") return /:(?:generateContent|streamGenerateContent)$/.test(clean) ? "gemini.generateContent" : null;
  if (/(?:^|\/)chat\/completions$/.test(clean)) return "openai.chat";
  if (/(?:^|\/)responses$/.test(clean)) return "openai.responses";
  if (/(?:^|\/)completions$/.test(clean)) return "openai.completions";
  if (provider === "local-openai" && /^\/completion$/.test(clean)) return "llamacpp.completion";
  return null;
}

/** Library default when a caller names no operation: the provider's main generation call. */
function defaultOperation(provider: ProviderKind, root: JsonObjectSpans): HealOperation {
  if (provider === "anthropic") return "anthropic.messages";
  if (provider === "gemini") return "gemini.generateContent";
  return findMember(root, "messages") ? "openai.chat" : "openai.responses";
}

/** Prefix of the heal note recorded on a turn whose request kvdiff left alone (H8). */
export const HEAL_SKIPPED_PREFIX = "heal skipped: ";

/*
 * H8: an ALLOWLIST of request shapes. Healing runs only when every field it can touch (the tool
 * list, the system prompt strings, the root object) and the containers around them (messages and
 * their contents, input items, Gemini contents and parts) match the operation's known schema. One
 * unrecognised element anywhere in those containers stops EVERY transformation (tool sorting,
 * timestamp pinning and key injection alike), and the reason is returned so the turn can record
 * it. Reasons name only fixed schema keys and array indexes, never request text.
 */

/*
 * Round 5: the allowlist is a STRUCTURAL validator, one table per operation. Every item of every
 * container healing reads or reorders must be a known variant (its discriminator: a part `type`,
 * an input item `type`, a message `role`, a Gemini part's payload key) AND carry that variant's
 * required fields with their JSON types; optional fields, when present, must have their types too.
 * Unknown extra members are allowed (they are forwarded untouched and healing never reads them),
 * but an unknown discriminator, a missing required field or a field of the wrong type is not.
 */

type Pred = (buf: Buffer, span: JsonSpan) => boolean;
/** A field rule: required predicate, or `{ opt }` for a field that may be absent. */
type FieldRule = Pred | { opt: Pred };
type Fields = Record<string, FieldRule>;

const isNullAt = (buf: Buffer, span: JsonSpan): boolean => buf[span.start] === 0x6e; // n(ull)
const isBoolAt = (buf: Buffer, span: JsonSpan): boolean => buf[span.start] === 0x74 || buf[span.start] === 0x66; // t(rue) / f(alse)
const STR: Pred = isStringAt;
const OBJ: Pred = isObjectAt;
const ARR: Pred = isArrayAt;
const BOOL: Pred = isBoolAt;
const anyOf = (...preds: Pred[]): Pred => (buf, span) => preds.some((p) => p(buf, span));
const opt = (p: Pred): FieldRule => ({ opt: p });
/** A string member equal to one of `values`. */
const oneOf = (...values: string[]): Pred => (buf, span) => isStringAt(buf, span) && values.includes(readString(buf, span) ?? "");

const stringAt = (buf: Buffer, span: JsonSpan | undefined): string | undefined =>
  span !== undefined && isStringAt(buf, span) ? readString(buf, span) : undefined;
const memberOf = (obj: JsonObjectSpans, key: string): JsonSpan | undefined => findMember(obj, key)?.value;

/** Array elements of `span`, or null when it is not an array. */
function arrayElements(buf: Buffer, span: JsonSpan | undefined): JsonSpan[] | null {
  return span !== undefined && isArrayAt(buf, span) ? readArray(buf, span.start).elements : null;
}

/** Null when every rule of `fields` holds on `obj`; else the first problem, naming only the key. */
function fieldsProblem(buf: Buffer, obj: JsonObjectSpans, fields: Fields, path: string): string | null {
  for (const [key, rule] of Object.entries(fields)) {
    const value = memberOf(obj, key);
    const pred = typeof rule === "function" ? rule : rule.opt;
    if (value === undefined) {
      if (typeof rule === "function") return `${path} has no ${key}`;
      continue;
    }
    if (!pred(buf, value)) return `${path}.${key} has an unsupported shape`;
  }
  return null;
}

/** Variants keyed by their `type` discriminator. */
type Variants = Record<string, Fields>;

/** Null when `span` is an object whose string `type` names a variant whose fields all hold. */
function typedItemProblem(buf: Buffer, span: JsonSpan, variants: Variants, path: string): string | null {
  if (!isObjectAt(buf, span)) return `${path} is not an object`;
  const obj = readObject(buf, span.start);
  const type = stringAt(buf, memberOf(obj, "type"));
  if (type === undefined) return `${path} has no string type`;
  if (!Object.hasOwn(variants, type)) return `${path} has an unsupported type`;
  return fieldsProblem(buf, obj, variants[type], path);
}

/** Null when `span` is an array whose every element is a supported variant. */
function typedListProblem(buf: Buffer, span: JsonSpan, variants: Variants, path: string): string | null {
  const items = arrayElements(buf, span);
  if (items === null) return `${path} is not a list`;
  for (let i = 0; i < items.length; i++) {
    const p = typedItemProblem(buf, items[i], variants, `${path}[${i}]`);
    if (p) return p;
  }
  return null;
}

/** Predicate form of `typedListProblem`, for a nested list (the problem is reported on its key). */
const listOf = (variants: () => Variants): Pred => (buf, span) => typedListProblem(buf, span, variants(), "") === null;

/** Content: a string, or a list of supported parts (null where the role allows it). */
function contentProblem(buf: Buffer, span: JsonSpan | undefined, path: string, parts: Variants, nullable: boolean): string | null {
  if (span === undefined || isNullAt(buf, span)) return nullable ? null : `${path} is missing`;
  if (isStringAt(buf, span)) return null;
  if (!isArrayAt(buf, span)) return `${path} is not a string or a list of typed parts`;
  return typedListProblem(buf, span, parts, path);
}

const CACHE = { cache_control: opt(OBJ) };

// ---- Anthropic Messages ----------------------------------------------------------------------

/** Blocks allowed inside a `tool_result`'s content list. */
const ANTHROPIC_RESULT_BLOCKS: Variants = {
  text: { text: STR, citations: opt(anyOf(ARR, isNullAt)), ...CACHE },
  image: { source: OBJ, ...CACHE },
  document: { source: OBJ, ...CACHE },
  search_result: { source: STR, title: STR, content: ARR, ...CACHE },
};

const ANTHROPIC_BLOCKS: Variants = {
  ...ANTHROPIC_RESULT_BLOCKS,
  tool_use: { id: STR, name: STR, input: OBJ, ...CACHE },
  server_tool_use: { id: STR, name: STR, input: OBJ, ...CACHE },
  tool_result: { tool_use_id: STR, content: opt(anyOf(STR, listOf(() => ANTHROPIC_RESULT_BLOCKS))), is_error: opt(BOOL), ...CACHE },
  web_search_tool_result: { tool_use_id: STR, content: anyOf(ARR, OBJ), ...CACHE },
  thinking: { thinking: STR, signature: STR },
  redacted_thinking: { data: STR },
  container_upload: { file_id: STR, ...CACHE },
};

const ANTHROPIC_SYSTEM_BLOCKS: Variants = { text: ANTHROPIC_RESULT_BLOCKS.text };

/** Anthropic server tools are versioned built-ins (`web_search_20250305`, `bash_20250124`). */
const ANTHROPIC_BUILTIN_TOOL = /^[a-z][a-z0-9_]*_\d{8}$/;

// ---- OpenAI Chat Completions ------------------------------------------------------------------

const CHAT_PARTS: Variants = {
  text: { text: STR },
  image_url: { image_url: OBJ },
  input_audio: { input_audio: OBJ },
  file: { file: OBJ },
  refusal: { refusal: STR },
};
const CHAT_TEXT_PARTS: Variants = { text: CHAT_PARTS.text };

const CHAT_TOOL_CALLS: Variants = {
  function: { id: STR, function: (buf, span) => isObjectAt(buf, span) && fieldsProblem(buf, readObject(buf, span.start), { name: STR, arguments: STR }, "") === null },
  custom: { id: STR, custom: (buf, span) => isObjectAt(buf, span) && fieldsProblem(buf, readObject(buf, span.start), { name: STR, input: STR }, "") === null },
};

/** Chat roles: the content parts each takes, whether its content may be null, and its own fields. */
const CHAT_ROLES: Record<string, { parts: Variants; nullable: boolean; fields: Fields }> = {
  system: { parts: CHAT_TEXT_PARTS, nullable: false, fields: { name: opt(STR) } },
  developer: { parts: CHAT_TEXT_PARTS, nullable: false, fields: { name: opt(STR) } },
  user: { parts: CHAT_PARTS, nullable: false, fields: { name: opt(STR) } },
  assistant: {
    parts: CHAT_PARTS,
    nullable: true,
    fields: { name: opt(STR), tool_calls: opt(listOf(() => CHAT_TOOL_CALLS)), function_call: opt(anyOf(OBJ, isNullAt)), refusal: opt(anyOf(STR, isNullAt)) },
  },
  tool: { parts: CHAT_TEXT_PARTS, nullable: false, fields: { tool_call_id: STR } },
  function: { parts: CHAT_TEXT_PARTS, nullable: true, fields: { name: STR } },
};

// ---- OpenAI Responses -------------------------------------------------------------------------

const RESPONSES_PARTS: Variants = {
  input_text: { text: STR },
  input_image: { image_url: opt(STR), file_id: opt(STR), detail: opt(STR) },
  input_file: { file_id: opt(STR), file_data: opt(STR), file_url: opt(STR), filename: opt(STR) },
  input_audio: { input_audio: OBJ },
  output_text: { text: STR, annotations: opt(ARR) },
  refusal: { refusal: STR },
};

const RESPONSES_ROLES = new Set(["user", "assistant", "system", "developer"]);
const OUTPUT = anyOf(STR, ARR);

/** Input items other than messages, by `type`, with the fields each requires. */
const RESPONSES_ITEMS: Variants = {
  function_call: { call_id: STR, name: STR, arguments: STR, id: opt(STR) },
  function_call_output: { call_id: STR, output: OUTPUT, id: opt(STR) },
  custom_tool_call: { call_id: STR, name: STR, input: STR, id: opt(STR) },
  custom_tool_call_output: { call_id: STR, output: OUTPUT, id: opt(STR) },
  reasoning: { summary: listOf(() => ({ summary_text: { text: STR } })), id: opt(STR), encrypted_content: opt(anyOf(STR, isNullAt)) },
  item_reference: { id: STR },
  local_shell_call: { call_id: STR, action: OBJ, id: opt(STR) },
  local_shell_call_output: { id: STR, output: STR },
  computer_call: { call_id: STR, action: OBJ, id: opt(STR) },
  computer_call_output: { call_id: STR, output: OBJ, id: opt(STR) },
  web_search_call: { id: STR },
  file_search_call: { id: STR },
  image_generation_call: { id: STR },
  code_interpreter_call: { id: STR },
  mcp_call: { id: STR, name: STR, server_label: STR, arguments: STR },
  mcp_list_tools: { id: STR, server_label: STR, tools: ARR },
  mcp_approval_request: { id: STR, name: STR, server_label: STR, arguments: STR },
  mcp_approval_response: { approval_request_id: STR, approve: BOOL },
};

/** Responses built-in tools: valid, but the tool list is then kept as sent. */
const RESPONSES_BUILTIN_TOOLS = new Set([
  "web_search",
  "web_search_preview",
  "web_search_preview_2025_03_11",
  "web_search_2025_08_26",
  "file_search",
  "computer_use_preview",
  "code_interpreter",
  "image_generation",
  "mcp",
  "local_shell",
]);

function responsesInputItemProblem(buf: Buffer, span: JsonSpan, path: string): string | null {
  if (!isObjectAt(buf, span)) return `${path} is not an object`;
  const item = readObject(buf, span.start);
  const typeSpan = memberOf(item, "type");
  const type = stringAt(buf, typeSpan);
  if (typeSpan !== undefined && type === undefined) return `${path} has no string type`;
  if (type === undefined || type === "message") {
    // A message (the `type` may be omitted): a role it supports and a supported content.
    const role = stringAt(buf, memberOf(item, "role"));
    if (role === undefined) return `${path} has no string role`;
    if (!RESPONSES_ROLES.has(role)) return `${path} has an unsupported role`;
    return contentProblem(buf, memberOf(item, "content"), `${path}.content`, RESPONSES_PARTS, false);
  }
  if (!Object.hasOwn(RESPONSES_ITEMS, type)) return `${path} has an unsupported type`;
  if (memberOf(item, "role") !== undefined) return `${path} has a role but is not a message`;
  return fieldsProblem(buf, item, RESPONSES_ITEMS[type], path);
}

// ---- Gemini generateContent -------------------------------------------------------------------

/** A Gemini part carries exactly ONE payload member (camelCase or snake_case spelling). */
const GEMINI_PAYLOADS: Record<string, Pred> = {
  text: STR,
  inlineData: OBJ,
  inline_data: OBJ,
  fileData: OBJ,
  file_data: OBJ,
  functionCall: (buf, span) => isObjectAt(buf, span) && fieldsProblem(buf, readObject(buf, span.start), { name: STR, args: opt(OBJ), id: opt(STR) }, "") === null,
  function_call: (buf, span) => isObjectAt(buf, span) && fieldsProblem(buf, readObject(buf, span.start), { name: STR, args: opt(OBJ), id: opt(STR) }, "") === null,
  functionResponse: (buf, span) => isObjectAt(buf, span) && fieldsProblem(buf, readObject(buf, span.start), { name: STR, response: OBJ, id: opt(STR) }, "") === null,
  function_response: (buf, span) => isObjectAt(buf, span) && fieldsProblem(buf, readObject(buf, span.start), { name: STR, response: OBJ, id: opt(STR) }, "") === null,
  executableCode: OBJ,
  executable_code: OBJ,
  codeExecutionResult: OBJ,
  code_execution_result: OBJ,
};
/** Members a part may carry beside its payload. */
const GEMINI_PART_EXTRAS: Fields = {
  thought: opt(BOOL),
  thoughtSignature: opt(STR),
  thought_signature: opt(STR),
  videoMetadata: opt(OBJ),
  video_metadata: opt(OBJ),
};
const GEMINI_ROLES = new Set(["user", "model", "function"]);

function geminiPartProblem(buf: Buffer, span: JsonSpan, path: string): string | null {
  if (!isObjectAt(buf, span)) return `${path} is not an object`;
  const part = readObject(buf, span.start);
  let payloads = 0;
  for (const m of part.members) {
    if (Object.hasOwn(GEMINI_PAYLOADS, m.key)) {
      payloads++;
      if (!GEMINI_PAYLOADS[m.key](buf, m.value)) return `${path}.${m.key} has an unsupported shape`;
    } else if (!Object.hasOwn(GEMINI_PART_EXTRAS, m.key)) {
      return `${path} has an unsupported member`;
    }
  }
  if (payloads !== 1) return `${path} does not carry exactly one supported payload`;
  return fieldsProblem(buf, part, GEMINI_PART_EXTRAS, path);
}

/** A Gemini Content: optional role it knows (any string on a system instruction), `parts` a list of parts. */
function geminiContentProblem(buf: Buffer, span: JsonSpan, path: string, system: boolean): string | null {
  if (!isObjectAt(buf, span)) return `${path} is not an object`;
  const content = readObject(buf, span.start);
  const role = memberOf(content, "role");
  if (role !== undefined) {
    if (!isStringAt(buf, role)) return `${path}.role is not a string`;
    if (!system && !GEMINI_ROLES.has(readString(buf, role) ?? "")) return `${path} has an unsupported role`;
  }
  const parts = arrayElements(buf, memberOf(content, "parts"));
  if (parts === null) return `${path}.parts is not a list`;
  for (let i = 0; i < parts.length; i++) {
    const p = geminiPartProblem(buf, parts[i], `${path}.parts[${i}]`);
    if (p) return p;
  }
  return null;
}

/** Gemini Tool entry keys: function declaration groups, and built-ins kept as sent. */
const GEMINI_DECL_KEYS = ["functionDeclarations", "function_declarations"];
const GEMINI_BUILTIN_TOOL_KEYS = new Set([
  "googleSearch",
  "google_search",
  "googleSearchRetrieval",
  "google_search_retrieval",
  "codeExecution",
  "code_execution",
  "urlContext",
  "url_context",
  "retrieval",
  "computerUse",
  "computer_use",
  "fileSearch",
  "file_search",
  "googleMaps",
  "google_maps",
]);

// ---- Per-operation containers -----------------------------------------------------------------

/** Null when every element of the operation's conversation containers has a supported shape. */
function conversationProblem(buf: Buffer, root: JsonObjectSpans, operation: HealOperation): string | null {
  const member = (key: string) => memberOf(root, key);
  switch (operation) {
    case "anthropic.messages": {
      const messages = arrayElements(buf, member("messages"));
      if (messages === null) return "messages is not a list";
      for (let i = 0; i < messages.length; i++) {
        const path = `messages[${i}]`;
        if (!isObjectAt(buf, messages[i])) return `${path} is not an object`;
        const msg = readObject(buf, messages[i].start);
        const role = stringAt(buf, memberOf(msg, "role"));
        if (role === undefined) return `${path} has no string role`;
        if (role !== "user" && role !== "assistant") return `${path} has an unsupported role`;
        const p = contentProblem(buf, memberOf(msg, "content"), `${path}.content`, ANTHROPIC_BLOCKS, false);
        if (p) return p;
      }
      const system = member("system");
      if (system !== undefined && !isStringAt(buf, system)) {
        if (!isArrayAt(buf, system)) return "system is not a string or a list of typed parts";
        const p = typedListProblem(buf, system, ANTHROPIC_SYSTEM_BLOCKS, "system");
        if (p) return p;
      }
      return null;
    }
    case "openai.chat": {
      const messages = arrayElements(buf, member("messages"));
      if (messages === null) return "messages is not a list";
      for (let i = 0; i < messages.length; i++) {
        const path = `messages[${i}]`;
        if (!isObjectAt(buf, messages[i])) return `${path} is not an object`;
        const msg = readObject(buf, messages[i].start);
        const role = stringAt(buf, memberOf(msg, "role"));
        if (role === undefined) return `${path} has no string role`;
        if (!Object.hasOwn(CHAT_ROLES, role)) return `${path} has an unsupported role`;
        const spec = CHAT_ROLES[role];
        const p =
          contentProblem(buf, memberOf(msg, "content"), `${path}.content`, spec.parts, spec.nullable) ?? fieldsProblem(buf, msg, spec.fields, path);
        if (p) return p;
      }
      return null;
    }
    case "openai.responses": {
      const instructions = member("instructions");
      if (instructions !== undefined && !isNullAt(buf, instructions) && !isStringAt(buf, instructions)) {
        return "instructions is not a string";
      }
      const input = member("input");
      if (input === undefined) return "input is missing";
      if (isStringAt(buf, input)) return null;
      const items = arrayElements(buf, input);
      if (items === null) return "input is not a string or a list";
      for (let i = 0; i < items.length; i++) {
        const p = responsesInputItemProblem(buf, items[i], `input[${i}]`);
        if (p) return p;
      }
      return null;
    }
    case "gemini.generateContent": {
      const contents = arrayElements(buf, member("contents"));
      if (contents === null) return "contents is not a list";
      for (let i = 0; i < contents.length; i++) {
        const p = geminiContentProblem(buf, contents[i], `contents[${i}]`, false);
        if (p) return p;
      }
      for (const key of ["systemInstruction", "system_instruction"]) {
        const si = member(key);
        if (si === undefined) continue;
        const p = geminiContentProblem(buf, si, key, true);
        if (p) return p;
      }
      return null;
    }
    default:
      return "this operation has no supported healing";
  }
}

const CHAT_FUNCTION: Fields = { name: STR, parameters: opt(OBJ), description: opt(STR), strict: opt(anyOf(BOOL, isNullAt)) };

/**
 * The tool list's shape: `problem` when any element is not a supported definition for the
 * operation (healing stops entirely), else whether the list may be sorted. A supported built-in
 * tool (`{"type":"web_search"}`) keeps the list as sent without blocking other healing.
 */
function toolsShape(buf: Buffer, root: JsonObjectSpans, provider: ProviderKind, operation: HealOperation): { problem: string | null; sortable: boolean } {
  const toolsSpan = memberOf(root, "tools");
  if (toolsSpan === undefined) return { problem: null, sortable: false };
  const tools = arrayElements(buf, toolsSpan);
  if (tools === null) return { problem: "tools is not a list", sortable: false };
  const fail = (problem: string) => ({ problem, sortable: false });
  let sortable = tools.length > 0;
  for (let i = 0; i < tools.length; i++) {
    const path = `tools[${i}]`;
    if (!isObjectAt(buf, tools[i])) return fail(`${path} is not an object`);
    const tool = readObject(buf, tools[i].start);
    if (provider === "gemini" || operation === "gemini.generateContent") {
      if (tool.members.length === 0) return fail(`${path} declares nothing`);
      for (const m of tool.members) {
        if (GEMINI_DECL_KEYS.includes(m.key)) {
          const decls = arrayElements(buf, m.value);
          if (decls === null) return fail(`${path}.${m.key} is not a list`);
          for (let j = 0; j < decls.length; j++) {
            if (!isObjectAt(buf, decls[j])) return fail(`${path}.${m.key}[${j}] is not an object`);
            const p = fieldsProblem(buf, readObject(buf, decls[j].start), { name: STR, description: opt(STR), parameters: opt(OBJ) }, `${path}.${m.key}[${j}]`);
            if (p) return fail(p);
          }
        } else if (!GEMINI_BUILTIN_TOOL_KEYS.has(m.key)) {
          return fail(`${path} has an unsupported member`);
        } else if (!isObjectAt(buf, m.value)) {
          return fail(`${path}.${m.key} has an unsupported shape`);
        }
      }
      continue;
    }
    const typeSpan = memberOf(tool, "type");
    if (typeSpan !== undefined && !isStringAt(buf, typeSpan)) return fail(`${path}.type is not a string`);
    const type = stringAt(buf, typeSpan);
    if (operation === "anthropic.messages") {
      const custom = type === undefined || type === "custom";
      if (!custom && !ANTHROPIC_BUILTIN_TOOL.test(type)) return fail(`${path} has an unsupported type`);
      const p = fieldsProblem(buf, tool, custom ? { name: STR, input_schema: opt(OBJ), description: opt(STR), ...CACHE } : { name: STR, ...CACHE }, path);
      if (p) return fail(p);
      continue;
    }
    // OpenAI Chat Completions and Responses: every tool has a string type.
    if (type === undefined) return fail(`${path} has no string type`);
    if (operation === "openai.chat") {
      if (type === "function") {
        const fn = memberOf(tool, "function");
        if (fn === undefined || !isObjectAt(buf, fn)) return fail(`${path} has no function`);
        const p = fieldsProblem(buf, readObject(buf, fn.start), CHAT_FUNCTION, `${path}.function`);
        if (p) return fail(p);
      } else if (type === "custom") {
        const p = fieldsProblem(buf, tool, { custom: OBJ }, path);
        if (p) return fail(p);
        if (!stringAt(buf, memberOf(readObject(buf, memberOf(tool, "custom")!.start), "name"))) return fail(`${path}.custom has no name`);
        sortable = false;
      } else {
        return fail(`${path} has an unsupported type`);
      }
      continue;
    }
    // Responses
    if (type === "function") {
      const p = fieldsProblem(buf, tool, CHAT_FUNCTION, path);
      if (p) return fail(p);
    } else if (type === "custom") {
      const p = fieldsProblem(buf, tool, { name: STR, description: opt(STR), format: opt(OBJ) }, path);
      if (p) return fail(p);
      sortable = false; // a valid freeform tool: the list is kept as sent
    } else if (RESPONSES_BUILTIN_TOOLS.has(type)) {
      sortable = false; // a built-in tool: valid, but the list is kept as sent
    } else {
      return fail(`${path} has an unsupported type`);
    }
  }
  return { problem: null, sortable };
}

export interface HealOptions {
  /**
   * The recognized generation operation (see `healOperationForRoute`). The body must have that
   * operation's shape before any transformation runs. Omitted: the provider's main generation call.
   */
  operation?: HealOperation;
  /** Reorder tool definitions by name, moving their original bytes (default: true). */
  sortTools?: boolean;
  /**
   * Auto-inject a stable prompt_cache_key on OpenAI requests when absent. Callers must pass it
   * only for endpoints where `acceptsPromptCacheKey` is true; it applies only to the `openai.chat`
   * and `openai.responses` operations, with their request shapes.
   */
  cacheKey?: string;
  /**
   * Pin standalone harness clock fields in system prompts to the baseline turn: a dedicated
   * field (`Current time: ...`, `Current date and time: ...`) at a line or sentence start whose
   * whole value is the clock, or a whole line stating the clock (`Today's date is ...`). Never
   * prose such as "only when the date is ..." or a rule that follows the value ("Current time:
   * 17:00 or later requires approval"), including one that wraps onto the next line (M8). Only the
   * value's bytes are replaced, and only when every other character of the text is identical. See
   * `CLOCK_FIELD_RE`, `clockFieldEnds`, `continuesOnNextLine` and `CLOCK_LINE_RE`.
   */
  healTimestamps?: boolean;
  /** Baseline raw JSON body from the previous turn in this conversation thread. */
  baselineBody?: string;
}

/** A date, date-time or clock time value, e.g. `2026-12-17`, `2026-12-17T10:00:00Z`, `10:00:00 UTC`. */
const CLOCK_VALUE = String.raw`(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?(?: ?(?:UTC|GMT))?)?|\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?: ?(?:UTC|GMT|Z))?)(?![\d:]|\.\d)`;

/** Field labels harnesses write for the CURRENT clock, followed by `:` or `=` (`Current time: ...`). */
const FIELD_LABEL = String.raw`(?:current\s+(?:utc\s+|local\s+|system\s+)?(?:date\s*(?:and|&|/)\s*time|date\s*time|datetime|timestamp|date|time|utc)|today(?:'s|’s)?\s+date)`;

/** Sentence-style clock statements, accepted only as a whole line of their own (`Today is ...`). */
const LINE_LABEL = String.raw`(?:today(?:'s|’s)?\s+date\s+is|today\s+is|(?:the\s+)?current\s+(?:date|time|date\s+and\s+time)\s+is)`;

/** Start of a line, optionally a list bullet (`- `, `* `, `• `). */
const LINE_START = String.raw`^[ \t]*(?:[-*•][ \t]+)?`;

/**
 * A dedicated clock field: `<label>: <value>` (or `=`) that starts a line or follows a sentence
 * or field boundary (`. `, `! `, `? `, `; `, `| `). `Escalate when Current time: ...` is prose,
 * not a field. Its value must also END the field; see `clockFieldEnds`.
 */
const CLOCK_FIELD_RE = new RegExp(
  String.raw`(?:${LINE_START}|(?<=[.!?;|][ \t]+))(${FIELD_LABEL}[ \t]*[:=][ \t]*)(${CLOCK_VALUE})`,
  "gim"
);

/** Another clock field right after a `;` or `|` separator (`Current date: X; Current time: Y`). */
const NEXT_FIELD_RE = new RegExp(String.raw`^[ \t]*[;|][ \t]*${FIELD_LABEL}[ \t]*[:=]`, "i");

/** Words that continue a condition into the next sentence (`17:00. Or later, ...`). */
const CONTINUATION_RE = /^(?:or|and|but|nor|unless|until|after|before|then|otherwise|onwards|later|earlier|only|except)\b/i;

/** How far past a clock value (or a line break) the field-boundary checks look (B02: bounded). */
const BOUNDARY_LOOKAHEAD = 160;

/** Offsets of every line terminator in `text`, found once (B02). */
function lineBreaks(text: string): number[] {
  const out: number[] = [];
  const re = /[\r\n\u2028\u2029]/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) out.push(m.index);
  return out;
}

/** End of the line containing `at`: the first line terminator at or after it, else text.length. */
function lineEndAt(breaks: number[], at: number, textLength: number): number {
  let lo = 0;
  let hi = breaks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (breaks[mid] < at) lo = mid + 1;
    else hi = mid;
  }
  return lo < breaks.length ? breaks[lo] : textLength;
}

/**
 * A lowercase line that is itself a one-word field (`cwd: /repo`, `model=x`), not a wrapped
 * sentence. A lowercase multi-word line (`requires approval: ask first`) is read as a continuation.
 */
const FIELD_LINE_RE = /^[a-z][\w.-]{0,40}[ \t]*[:=]/;

/**
 * M8: whether the line ending at `lineEnd` CONTINUES on the next line, as a soft-wrapped sentence
 * does (`Current time: 17:00` / `or later requires approval.`). The next line continues it when it
 * starts with a continuation word, or with a lowercase letter or `(`, `,`, `;`, `&` and is not a
 * one-word field. A blank line (paragraph break), a capitalised sentence, a tag, a bullet or the
 * end of the text ends it. Deliberately narrow: when in doubt the value is not pinned.
 */
function continuesOnNextLine(text: string, lineEnd: number): boolean {
  if (lineEnd >= text.length) return false;
  const nextStart = text.startsWith("\r\n", lineEnd) ? lineEnd + 2 : lineEnd + 1;
  const ahead = text.slice(nextStart, nextStart + BOUNDARY_LOOKAHEAD);
  const firstLine = ahead.split(/[\r\n\u2028\u2029]/, 1)[0];
  const next = firstLine.replace(/^[ \t]+/, "");
  if (next === "") return false;
  if (CONTINUATION_RE.test(next)) return true;
  if (FIELD_LINE_RE.test(next)) return false;
  return /^[a-z(,;&]/.test(next);
}

/**
 * Whether the clock value ending at `at` is the WHOLE value of its field: nothing follows it on
 * the line (or only a closing `.`/`;`/`|`) and the sentence does not continue on the next line,
 * or an unambiguous boundary before more content on the same line (a new sentence that is not a
 * continuation, another field, a table cell). Plain whitespace followed by prose (`Current time:
 * 17:00 or later requires approval`) is a rule, not a field, and so is a comma clause or a value
 * whose sentence wraps onto the next line (M8). B02: every check reads a bounded window after
 * `at`; the line end comes from `breaks`, computed once per text.
 */
function clockFieldEnds(text: string, at: number, breaks: number[]): boolean {
  const lineEnd = lineEndAt(breaks, at, text.length);
  const end = Math.min(lineEnd, at + BOUNDARY_LOOKAHEAD);
  const rest = text.slice(at, end);
  if (end === lineEnd && /^[ \t]*[.;|]?[ \t]*$/.test(rest)) return !continuesOnNextLine(text, lineEnd);
  if (NEXT_FIELD_RE.test(rest)) return true;
  // A table cell: `| Current time: 09:00 | Model: x |`.
  if (/^[ \t]+\|[ \t]/.test(rest)) return true;
  const sentence = /^[.!?][ \t]+(\S)/.exec(rest);
  if (sentence === null) return false;
  const after = rest.slice(sentence[0].length - 1);
  return /^[A-Z<*•-]/.test(after) && !CONTINUATION_RE.test(after);
}

/** A whole line that only states the clock: `Today is 2026-12-17.`, `Today's date is ...`. */
const CLOCK_LINE_RE = new RegExp(String.raw`${LINE_START}(${LINE_LABEL}[ \t]+)(${CLOCK_VALUE})(?=[ \t]*\.?[ \t]*(?:\r?\n|$))`, "gim");

/** Decoded [start, end) of each recognized clock value in `text`, in order and non-overlapping. */
function clockValueSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let breaks: number[] | null = null;
  for (const re of [CLOCK_FIELD_RE, CLOCK_LINE_RE]) {
    for (const m of text.matchAll(re)) {
      const valueStart = (m.index ?? 0) + m[0].length - m[2].length;
      const valueEnd = valueStart + m[2].length;
      breaks ??= lineBreaks(text);
      if (re === CLOCK_FIELD_RE ? !clockFieldEnds(text, valueEnd, breaks) : continuesOnNextLine(text, lineEndAt(breaks, valueEnd, text.length))) {
        continue;
      }
      spans.push([valueStart, valueEnd]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  return spans.filter((s, i) => i === 0 || s[0] >= spans[i - 1][1]);
}

/**
 * When `currText` differs from `prevText` ONLY inside recognized clock values (and both have the
 * same number of them), the [currSpan, baselineValue] pairs that reproduce `prevText`; else null.
 */
function clockPins(prevText: string | undefined, currText: string | undefined): Array<{ span: [number, number]; value: string }> | null {
  if (prevText === undefined || currText === undefined || prevText === currText) return null;
  const prev = clockValueSpans(prevText);
  const curr = clockValueSpans(currText);
  if (prev.length === 0 || prev.length !== curr.length) return null;
  let pLast = 0;
  let cLast = 0;
  const pins: Array<{ span: [number, number]; value: string }> = [];
  for (let i = 0; i < prev.length; i++) {
    if (prevText.slice(pLast, prev[i][0]) !== currText.slice(cLast, curr[i][0])) return null;
    const value = prevText.slice(prev[i][0], prev[i][1]);
    if (value !== currText.slice(curr[i][0], curr[i][1])) pins.push({ span: curr[i], value });
    pLast = prev[i][1];
    cLast = curr[i][1];
  }
  if (prevText.slice(pLast) !== currText.slice(cLast)) return null;
  return pins;
}

type TextSpans = Map<string, JsonSpan>;

/**
 * System-prompt string spans keyed by their position (`system`, `system.3`, `parts.0`,
 * `instructions`, `messages.2`), found in ONE walk: each relevant array and element is read once.
 * Only the operation's own fields are read: Chat Completions has leading system/developer
 * messages, the Responses API has `instructions`. A gateway extension of the other name is not
 * part of the operation and is never rewritten.
 */
function systemTextSpans(provider: ProviderKind, operation: HealOperation, buf: Buffer, root: JsonObjectSpans): TextSpans {
  const out: TextSpans = new Map();
  const member = (obj: JsonObjectSpans, key: string) => findMember(obj, key)?.value;
  const elementsOf = (span: JsonSpan | undefined) => (span && isArrayAt(buf, span) ? readArray(buf, span.start).elements : []);
  const textOf = (el: JsonSpan, key: string) => (isObjectAt(buf, el) ? member(readObject(buf, el.start), key) : undefined);
  if (provider === "anthropic") {
    const system = member(root, "system");
    if (system && !isArrayAt(buf, system)) out.set("system", system);
    elementsOf(system).forEach((el, i) => {
      const text = textOf(el, "text");
      if (text) out.set(`system.${i}`, text);
    });
    return out;
  }
  if (provider === "gemini") {
    const si = member(root, "systemInstruction") ?? member(root, "system_instruction");
    const parts = si && isObjectAt(buf, si) ? member(readObject(buf, si.start), "parts") : undefined;
    elementsOf(parts).forEach((el, i) => {
      const text = textOf(el, "text");
      if (text) out.set(`parts.${i}`, text);
    });
    return out;
  }
  // OpenAI / local-openai: Responses `instructions`, or Chat Completions leading system/developer messages
  if (operation === "openai.responses") {
    const instructions = member(root, "instructions");
    if (instructions) out.set("instructions", instructions);
    return out;
  }
  if (operation !== "openai.chat") return out;
  const messages = elementsOf(member(root, "messages"));
  for (let i = 0; i < messages.length; i++) {
    if (!isObjectAt(buf, messages[i])) break;
    const msg = readObject(buf, messages[i].start);
    const roleSpan = member(msg, "role");
    const role = roleSpan ? readString(buf, roleSpan) : undefined;
    if (role !== "system" && role !== "developer") break;
    const content = member(msg, "content");
    if (content) out.set(`messages.${i}`, content);
  }
  return out;
}

/**
 * Byte edits that pin each changed clock value in `curr` to the baseline's value. Only the value's
 * own bytes are replaced; every other byte of the string, escapes included, stays as sent. A
 * value whose bytes are escaped in the current request is left alone.
 */
function timestampEdits(
  provider: ProviderKind,
  operation: HealOperation,
  curr: Buffer,
  currRoot: JsonObjectSpans,
  baselineBody: string
): ByteEdit[] {
  try {
    JSON.parse(baselineBody);
  } catch {
    return [];
  }
  const base = Buffer.from(baselineBody, "utf8");
  const baseStart = skipWs(base, 0);
  if (!isObjectAt(base, { start: baseStart, end: base.length })) return [];
  const baseRoot = readObject(base, baseStart);
  if (hasDuplicateKeys(baseRoot)) return [];

  const baseSpans = systemTextSpans(provider, operation, base, baseRoot);
  const edits: ByteEdit[] = [];
  for (const [key, cSpan] of systemTextSpans(provider, operation, curr, currRoot)) {
    const bSpan = baseSpans.get(key);
    if (!bSpan) continue;
    const currText = readString(curr, cSpan);
    const pins = clockPins(readString(base, bSpan), currText);
    if (!pins || pins.length === 0 || currText === undefined) continue;
    const offsets = stringUnitOffsets(curr, cSpan);
    const fieldEdits: ByteEdit[] = [];
    for (const { span, value } of pins) {
      const start = offsets[span[0]];
      const end = offsets[span[1]];
      // Clock values are plain ASCII; escaped spellings are not rewritten.
      if (curr.toString("latin1", start, end) !== currText.slice(span[0], span[1])) {
        fieldEdits.length = 0;
        break;
      }
      fieldEdits.push({ start, end, bytes: Buffer.from(value, "utf8") });
    }
    edits.push(...fieldEdits);
  }
  return edits;
}

export function healRequestPayload(
  provider: ProviderKind,
  rawBody: Buffer,
  options?: HealOptions
): { body: Buffer; changes: string[]; skipped?: string } {
  const unchanged = { body: rawBody, changes: [] as string[] };
  const skip = (reason: string) => ({ ...unchanged, skipped: reason });
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return skip("body is not JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return skip("body is not a JSON object");
  }

  try {
    const root = readObject(rawBody, skipWs(rawBody, 0));
    // The upstream's choice between duplicate keys is not ours to second-guess
    if (hasDuplicateKeys(root)) return skip("body has duplicate keys");

    const operation = options?.operation ?? defaultOperation(provider, root);
    // H8: validate every relevant element before any mutation is queued.
    const problem = conversationProblem(rawBody, root, operation);
    if (problem) return skip(problem);
    const tools = toolsShape(rawBody, root, provider, operation);
    if (tools.problem) return skip(tools.problem);

    const edits: ByteEdit[] = [];
    const changes: string[] = [];

    const toolsMember = findMember(root, "tools");
    if (options?.sortTools !== false && toolsMember && isArrayAt(rawBody, toolsMember.value)) {
      const toolsArr = readArray(rawBody, toolsMember.value.start);
      // Validated above: every tool is a definition of the operation. Gemini groups are sorted one
      // by one; elsewhere the list is sorted only when every tool is a named function (a built-in
      // tool such as `{"type":"web_search"}` keeps the list as sent).
      if (provider === "gemini" || tools.sortable) {
        if (provider === "gemini") {
          let declCount = 0;
          for (const entry of toolsArr.elements) {
            const block = readObject(rawBody, entry.start);
            for (const declKey of ["functionDeclarations", "function_declarations"]) {
              const decls = findMember(block, declKey);
              if (!decls) continue;
              const declArr = readArray(rawBody, decls.value.start);
              if (declArr.elements.length === 0) continue;
              const bytes = reorderPlain(rawBody, declArr);
              if (bytes) {
                edits.push({ start: declArr.start, end: declArr.end, bytes });
                declCount += declArr.elements.length;
              }
            }
          }
          if (declCount > 0) changes.push(`reordered ${declCount} Gemini function declarations by name`);
        } else {
          const bytes =
            provider === "anthropic" ? reorderAnthropicTools(rawBody, toolsArr) : reorderPlain(rawBody, toolsArr);
          if (bytes) {
            edits.push({ start: toolsArr.start, end: toolsArr.end, bytes });
            changes.push(`reordered ${toolsArr.elements.length} tool definitions by name`);
          }
        }
      }
    }

    if (options?.healTimestamps && options.baselineBody) {
      const tsEdits = timestampEdits(provider, operation, rawBody, root, options.baselineBody);
      if (tsEdits.length > 0) {
        edits.push(...tsEdits);
        changes.push("pinned volatile system timestamp to baseline");
      }
    }

    const keyedOperation = operation === "openai.chat" || operation === "openai.responses";
    if (options?.cacheKey && provider === "openai" && keyedOperation && !findMember(root, "prompt_cache_key")) {
      const value = JSON.stringify(options.cacheKey);
      const last = root.members[root.members.length - 1];
      edits.push(
        last
          ? { start: last.value.end, end: last.value.end, bytes: Buffer.from(`,"prompt_cache_key":${value}`, "utf8") }
          : { start: root.start + 1, end: root.start + 1, bytes: Buffer.from(`"prompt_cache_key":${value}`, "utf8") }
      );
      changes.push(`injected stable prompt_cache_key (${options.cacheKey})`);
    }

    if (edits.length === 0) return unchanged;
    const body = applyEdits(rawBody, edits);
    JSON.parse(body.toString("utf8")); // defensive: never forward something we broke
    return { body, changes };
  } catch {
    return skip("body could not be read safely");
  }
}
