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
 * H8: an ALLOWLIST of request shapes. Healing runs only when the request matches its operation's
 * schema table (`OPERATION_SCHEMAS` below). One unrecognised element anywhere the table reaches
 * stops EVERY transformation (tool sorting, timestamp pinning and key injection alike), and the
 * reason is returned so the turn can record it. Reasons name only fixed schema keys and array
 * indexes, never request text.
 *
 * Round 6: ONE schema table per operation, and the table is the whole rule.
 * - Each member a table names must have the table's shape, down to the end: every list is checked
 *   element by element, every object is a table of its own, a discriminated item (a part `type`,
 *   an input item `type`, a message `role`) must name a variant of the table, and a variant with
 *   required alternatives (`input_image`: `image_url` or `file_id`) needs one of them.
 * - The only objects not described further are named payloads healing never looks inside: JSON
 *   schemas, tool call arguments, computer actions and Gemini built-in tool settings (`OPAQUE`).
 * - Tool names and call ids are nonempty strings (6A02), an optional call id included when it is
 *   present. Anthropic built-in tools must belong to a known family (`bash_20250124`,
 *   `web_search_20250305`, ...), not just look versioned.
 * - Round 7: a variant must carry what its provider requires. An assistant chat message needs a
 *   payload (content, a call, a refusal or an audio reference), and a recognised Responses
 *   built-in tool its required members (`file_search`: `vector_store_ids`).
 * - Round 8: every table is CLOSED, the request's top level included. A member a table does not
 *   name is not understood, so the request is forwarded as sent; the next shape a provider adds is
 *   refused by default until a table names it. Settings healing never reads (`temperature`,
 *   `stream`, a built-in tool's options) are named as `SETTING`. A whole tool definition still
 *   moves as one unit when tools are sorted.
 * - The operation must belong to the provider: an OpenAI operation is never healed as Anthropic.
 */

/** A rule for one JSON value: null when it holds, else the problem (schema keys and indexes only). */
type Rule = (buf: Buffer, span: JsonSpan, path: string) => string | null;
/**
 * A rule for an object that has already been read (so each object is read once). `tagKey` is the
 * discriminator member a `tagged` caller already matched; the variant does not list it.
 */
type ObjectRule = (buf: Buffer, obj: JsonObjectSpans, path: string, tagKey?: string) => string | null;
/** A member rule: required, or `{ opt }` for a member that may be absent. */
type MemberRule = Rule | { opt: Rule };

type JsonKind = "string" | "array" | "object" | "null" | "boolean" | "number";
function kindAt(buf: Buffer, span: JsonSpan): JsonKind {
  switch (buf[span.start]) {
    case 0x22:
      return "string";
    case 0x5b:
      return "array";
    case 0x7b:
      return "object";
    case 0x6e:
      return "null";
    case 0x74:
    case 0x66:
      return "boolean";
    default:
      return "number";
  }
}

const childPath = (path: string, key: string): string => (path === "" ? key : `${path}.${key}`);
const subject = (path: string): string => (path === "" ? "body" : path);
const stringAt = (buf: Buffer, span: JsonSpan | undefined): string | undefined =>
  span !== undefined && isStringAt(buf, span) ? readString(buf, span) : undefined;
const memberOf = (obj: JsonObjectSpans, key: string): JsonSpan | undefined => findMember(obj, key)?.value;

const ok: Rule = () => null;
/**
 * A request setting healing never reads or moves (`temperature`, `stream`, `metadata`, a built-in
 * tool's options): any JSON value. Only a member a table names may hold one (H8, round 8).
 */
const SETTING: Rule = ok;
/** Dispatch on the value's JSON kind; any other kind is `${path} is not ${label}`. */
const kinds =
  (label: string, byKind: Partial<Record<JsonKind, Rule>>): Rule =>
  (buf, span, path) => {
    const rule = byKind[kindAt(buf, span)];
    return rule ? rule(buf, span, path) : `${subject(path)} is not ${label}`;
  };
const STR = kinds("a string", { string: ok });
const BOOL = kinds("a boolean", { boolean: ok });
const NUM = kinds("a number", { number: ok });
/** A nonempty string: tool names, call ids (6A02). */
const NAME: Rule = (buf, span, path) => (stringAt(buf, span) ? null : `${subject(path)} is not a nonempty string`);
/** A named payload object healing never looks inside (a JSON schema, call arguments, an action). */
const OPAQUE = kinds("an object", { object: ok });
const enumOf =
  (...values: string[]): Rule =>
  (buf, span, path) =>
    values.includes(stringAt(buf, span) ?? "\u0000") ? null : `${subject(path)} has an unsupported value`;
const orNull = (rule: Rule): Rule => (buf, span, path) => (kindAt(buf, span) === "null" ? null : rule(buf, span, path));
const opt = (rule: Rule): MemberRule => ({ opt: rule });

/** Every element of a list holds `item`. */
const listItems =
  (item: Rule): Rule =>
  (buf, span, path) => {
    const elements = readArray(buf, span.start).elements;
    for (let i = 0; i < elements.length; i++) {
      const problem = item(buf, elements[i], `${path}[${i}]`);
      if (problem) return problem;
    }
    return null;
  };
const list = (item: Rule): Rule => kinds("a list", { array: listItems(item) });

/** An object; one that names a key twice does not say which value the provider reads (R16). */
const object = (rule: ObjectRule): Rule =>
  kinds("an object", {
    object: (buf, span, path) => {
      const obj = readObject(buf, span.start);
      return hasDuplicateKeys(obj) ? `${subject(path)} has duplicate keys` : rule(buf, obj, path);
    },
  });

/**
 * The named members hold; `oneOf`: at least one of these keys is present.
 *
 * H8 (round 8): the table is CLOSED. A member it does not name (other than the discriminator its
 * `tagged` caller matched) is not understood, so the request is refused: the next shape a provider
 * adds is forwarded as sent until a table names it. The reason never quotes the unknown key, which
 * only the request chose.
 */
const members =
  (spec: Record<string, MemberRule>, oneOf?: readonly string[]): ObjectRule =>
  (buf, obj, path, tagKey) => {
    for (const [key, rule] of Object.entries(spec)) {
      const value = memberOf(obj, key);
      if (value === undefined) {
        if (typeof rule === "function") return `${subject(path)} has no ${key}`;
        continue;
      }
      const problem = (typeof rule === "function" ? rule : rule.opt)(buf, value, childPath(path, key));
      if (problem) return problem;
    }
    if (oneOf && !oneOf.some((key) => memberOf(obj, key) !== undefined)) return `${subject(path)} has none of ${oneOf.join(", ")}`;
    if (obj.members.some((m) => m.key !== tagKey && !Object.hasOwn(spec, m.key))) return `${subject(path)} has an unsupported member`;
    return null;
  };
const record = (spec: Record<string, MemberRule>, oneOf?: readonly string[]): Rule => object(members(spec, oneOf));

/**
 * A discriminated object: its `key` member (default `type`) names a variant of `variants`; an
 * object without it is the `absent` variant when one is given.
 */
function tagged(
  variants: Record<string, ObjectRule> | ((tag: string) => ObjectRule | undefined),
  options: { key?: string; absent?: string } = {}
): Rule {
  const key = options.key ?? "type";
  const variantOf = typeof variants === "function" ? variants : (tag: string) => (Object.hasOwn(variants, tag) ? variants[tag] : undefined);
  return object((buf, obj, path) => {
    const tagSpan = memberOf(obj, key);
    const tag = tagSpan === undefined ? options.absent : stringAt(buf, tagSpan);
    if (tag === undefined) return `${subject(path)} has no string ${key}`;
    const variant = variantOf(tag);
    if (!variant) return `${subject(path)} has an unsupported ${key}`;
    return variant(buf, obj, path, key);
  });
}

/**
 * N34: why a Gemini object does not say which value the provider reads, or null. Either a key
 * appears twice, or the object carries both names of one field: Gemini reads a field under its
 * camelCase and its snake_case name alike (`systemInstruction`, `system_instruction`). The two
 * names are spelled out only when `known` (they are schema keys); a reason never quotes a key
 * that only the request chose.
 */
function namedTwice(obj: JsonObjectSpans, known: (key: string) => boolean): string | null {
  const seen = new Map<string, string>();
  for (const m of obj.members) {
    const field = m.key.replace(/_(.)/g, (_match, next: string) => next.toUpperCase());
    const first = seen.get(field);
    if (first === undefined) {
      seen.set(field, m.key);
      continue;
    }
    if (first === m.key) return "has duplicate keys";
    return known(first) && known(m.key) ? `has both ${first} and ${m.key}` : "has both spellings of one field";
  }
  return null;
}

/** An object whose EVERY member is in `allowed` (Gemini parts and tool entries); `exactlyOne` of `payloads`. */
const closed = (allowed: Record<string, Rule>, payloads?: readonly string[]): Rule =>
  object((buf, obj, path) => {
    if (obj.members.length === 0) return `${subject(path)} declares nothing`;
    let payloadCount = 0;
    for (const m of obj.members) {
      if (!Object.hasOwn(allowed, m.key)) return `${subject(path)} has an unsupported member`;
      if (payloads?.includes(m.key)) payloadCount++;
      const problem = allowed[m.key](buf, m.value, childPath(path, m.key));
      if (problem) return problem;
    }
    // Every member is a schema key here, so the reason may name them.
    const twice = namedTwice(obj, () => true);
    if (twice) return `${subject(path)} ${twice}`;
    if (payloads && payloadCount !== 1) return `${subject(path)} does not carry exactly one supported payload`;
    return null;
  });

/** A Gemini object: `record`, refused first when it names a field twice (N34). */
const geminiRecord = (spec: Record<string, MemberRule>, oneOf?: readonly string[]): Rule => {
  const rule = members(spec, oneOf);
  return object((buf, obj, path) => {
    const twice = namedTwice(obj, (key) => Object.hasOwn(spec, key));
    return twice ? `${subject(path)} ${twice}` : rule(buf, obj, path);
  });
};

/** Content: a string, or a list of the given parts (and null where `nullable`). */
const content = (parts: Rule, nullable = false): Rule =>
  kinds("a string or a list of typed parts", { string: ok, array: listItems(parts), ...(nullable ? { null: ok } : {}) });

// ---- Anthropic Messages ----------------------------------------------------------------------

const A_CACHE = { cache_control: opt(record({ type: enumOf("ephemeral"), ttl: opt(STR) })) };
/** Where a citation points; the API fills these in, and healing never reads them. */
const A_CITED_RANGE = {
  document_index: opt(NUM),
  document_title: opt(orNull(STR)),
  file_id: opt(orNull(STR)),
  start_char_index: opt(NUM),
  end_char_index: opt(NUM),
  start_page_number: opt(NUM),
  end_page_number: opt(NUM),
  start_block_index: opt(NUM),
  end_block_index: opt(NUM),
};
const A_CITATION = tagged({
  char_location: members({ cited_text: STR, ...A_CITED_RANGE }),
  page_location: members({ cited_text: STR, ...A_CITED_RANGE }),
  content_block_location: members({ cited_text: STR, ...A_CITED_RANGE }),
  web_search_result_location: members({ cited_text: STR, url: STR, title: opt(orNull(STR)), encrypted_index: opt(STR) }),
  search_result_location: members({
    cited_text: STR,
    source: opt(STR),
    title: opt(orNull(STR)),
    search_result_index: opt(NUM),
    start_block_index: opt(NUM),
    end_block_index: opt(NUM),
  }),
});
const A_TEXT = members({ text: STR, citations: opt(orNull(list(A_CITATION))), ...A_CACHE });
const A_IMAGE = members({
  source: tagged({ base64: members({ media_type: STR, data: STR }), url: members({ url: STR }), file: members({ file_id: STR }) }),
  ...A_CACHE,
});
/** A document's or search result's citation setting. */
const A_CITATIONS_SETTING = { citations: opt(orNull(record({ enabled: opt(BOOL) }))) };
const A_DOCUMENT = members({
  source: tagged({
    base64: members({ media_type: STR, data: STR }),
    text: members({ media_type: STR, data: STR }),
    url: members({ url: STR }),
    file: members({ file_id: STR }),
    content: members({ content: content(tagged({ text: A_TEXT, image: A_IMAGE })) }),
  }),
  title: opt(orNull(STR)),
  context: opt(orNull(STR)),
  ...A_CITATIONS_SETTING,
  ...A_CACHE,
});
/** Blocks allowed inside a `tool_result`'s content list. */
const A_RESULT_BLOCKS: Record<string, ObjectRule> = {
  text: A_TEXT,
  image: A_IMAGE,
  document: A_DOCUMENT,
  search_result: members({ source: STR, title: STR, content: list(tagged({ text: A_TEXT })), ...A_CITATIONS_SETTING, ...A_CACHE }),
};
const A_BLOCK = tagged({
  ...A_RESULT_BLOCKS,
  tool_use: members({ id: NAME, name: NAME, input: OPAQUE, ...A_CACHE }),
  server_tool_use: members({ id: NAME, name: NAME, input: OPAQUE, ...A_CACHE }),
  tool_result: members({ tool_use_id: NAME, content: opt(content(tagged(A_RESULT_BLOCKS))), is_error: opt(BOOL), ...A_CACHE }),
  web_search_tool_result: members({
    tool_use_id: NAME,
    content: kinds("a list of results or an error", {
      array: listItems(tagged({ web_search_result: members({ url: STR, title: STR, encrypted_content: STR, page_age: opt(orNull(STR)) }) })),
      object: tagged({ web_search_tool_result_error: members({ error_code: STR }) }),
    }),
    ...A_CACHE,
  }),
  thinking: members({ thinking: STR, signature: STR }),
  redacted_thinking: members({ data: STR }),
  container_upload: members({ file_id: STR, ...A_CACHE }),
});

/** Members every Anthropic tool definition may carry; healing moves a definition whole. */
const A_TOOL_COMMON = { defer_loading: opt(BOOL), allowed_callers: opt(list(STR)), strict: opt(BOOL), ...A_CACHE };
const A_CUSTOM_TOOL = members({
  name: NAME,
  input_schema: opt(OPAQUE),
  description: opt(STR),
  input_examples: opt(list(OPAQUE)),
  eager_input_streaming: opt(orNull(BOOL)),
  ...A_TOOL_COMMON,
});
/** Anthropic server tools: a known family with an 8-digit version, and that family's settings. */
const A_BUILTIN_SETTINGS: Record<string, Record<string, MemberRule>> = {
  bash: {},
  code_execution: {},
  memory: {},
  computer: { display_width_px: NUM, display_height_px: NUM, display_number: opt(orNull(NUM)), enable_zoom: opt(BOOL) },
  text_editor: { max_characters: opt(orNull(NUM)) },
  web_fetch: {
    max_uses: opt(orNull(NUM)),
    allowed_domains: opt(orNull(list(STR))),
    blocked_domains: opt(orNull(list(STR))),
    citations: opt(orNull(OPAQUE)),
    max_content_tokens: opt(orNull(NUM)),
  },
  web_search: {
    max_uses: opt(orNull(NUM)),
    allowed_domains: opt(orNull(list(STR))),
    blocked_domains: opt(orNull(list(STR))),
    user_location: opt(orNull(OPAQUE)),
  },
};
const A_BUILTIN_TOOLS = Object.fromEntries(
  Object.entries(A_BUILTIN_SETTINGS).map(([family, settings]) => [family, members({ name: NAME, ...settings, ...A_TOOL_COMMON })])
);
const ANTHROPIC_TOOL = tagged(
  (type) => {
    if (type === "custom") return A_CUSTOM_TOOL;
    const family = /^([a-z_]+)_\d{8}$/.exec(type)?.[1];
    return family !== undefined && Object.hasOwn(A_BUILTIN_TOOLS, family) ? A_BUILTIN_TOOLS[family] : undefined;
  },
  { absent: "custom" }
);

const ANTHROPIC_MESSAGES: Rule = record({
  model: opt(SETTING),
  messages: list(record({ role: enumOf("user", "assistant"), content: content(A_BLOCK) })),
  system: opt(content(tagged({ text: A_TEXT }))),
  tools: opt(list(ANTHROPIC_TOOL)),
  // Settings healing never reads. Anything else at the top level is not understood (H8, round 8).
  max_tokens: opt(SETTING),
  metadata: opt(SETTING),
  stop_sequences: opt(SETTING),
  stream: opt(SETTING),
  temperature: opt(SETTING),
  top_p: opt(SETTING),
  top_k: opt(SETTING),
  tool_choice: opt(SETTING),
  thinking: opt(SETTING),
  service_tier: opt(SETTING),
  container: opt(SETTING),
  mcp_servers: opt(SETTING),
  context_management: opt(SETTING),
  output_config: opt(SETTING),
  output_format: opt(SETTING),
  inference_geo: opt(SETTING),
  // S09: automatic prompt caching marks the request itself as a cache breakpoint.
  ...A_CACHE,
});

// ---- OpenAI Chat Completions ------------------------------------------------------------------

const C_TEXT_PART = tagged({ text: members({ text: STR }) });
const C_PART = tagged({
  text: members({ text: STR }),
  image_url: members({ image_url: record({ url: STR, detail: opt(STR) }) }),
  input_audio: members({ input_audio: record({ data: STR, format: STR }) }),
  file: members({ file: record({ file_id: opt(STR), file_data: opt(STR), filename: opt(STR) }, ["file_id", "file_data"]) }),
  refusal: members({ refusal: STR }),
});
const C_TOOL_CALL = tagged({
  function: members({ id: NAME, function: record({ name: NAME, arguments: STR }) }),
  custom: members({ id: NAME, custom: record({ name: NAME, input: STR }) }),
});
/** What an assistant message can carry; a message with none of them says nothing (H8). */
const C_ASSISTANT_PAYLOADS = ["content", "tool_calls", "function_call", "refusal", "audio"];
const C_ASSISTANT_MEMBERS = members({
  content: opt(content(C_PART, true)),
  name: opt(STR),
  // R16: SDKs serialise an absent list as null.
  tool_calls: opt(orNull(list(C_TOOL_CALL))),
  function_call: opt(orNull(record({ name: NAME, arguments: STR }))),
  refusal: opt(orNull(STR)),
  audio: opt(orNull(record({ id: NAME }))),
});
/**
 * Present and not empty-handed. A `null` member, an empty list (`content: []`, `tool_calls: []`)
 * and an empty refusal carry nothing (H8, round 8). Empty content TEXT is a real reply the model
 * gave, so it counts.
 */
function carries(buf: Buffer, obj: JsonObjectSpans, key: string): boolean {
  const value = memberOf(obj, key);
  if (value === undefined) return false;
  const kind = kindAt(buf, value);
  if (kind === "null") return false;
  if (kind === "array") return readArray(buf, value.start).elements.length > 0;
  if (kind === "string" && key === "refusal") return stringAt(buf, value) !== "";
  return true;
}
const C_ASSISTANT: ObjectRule = (buf, obj, path, tagKey) =>
  C_ASSISTANT_MEMBERS(buf, obj, path, tagKey) ??
  (C_ASSISTANT_PAYLOADS.some((key) => carries(buf, obj, key)) ? null : `${subject(path)} has none of ${C_ASSISTANT_PAYLOADS.join(", ")}`);
const C_MESSAGE = tagged(
  {
    system: members({ content: content(C_TEXT_PART), name: opt(STR) }),
    developer: members({ content: content(C_TEXT_PART), name: opt(STR) }),
    user: members({ content: content(C_PART), name: opt(STR) }),
    assistant: C_ASSISTANT,
    tool: members({ content: content(C_TEXT_PART), tool_call_id: NAME }),
    // H8 (round 8): the legacy function message's content is required (it may be null).
    function: members({ content: kinds("a string or null", { string: ok, null: ok }), name: NAME }),
  },
  { key: "role" }
);
const FUNCTION_DEFINITION = { name: NAME, parameters: opt(OPAQUE), description: opt(STR), strict: opt(orNull(BOOL)) };

/** Chat Completions settings healing never reads. */
const C_SETTINGS: Record<string, MemberRule> = Object.fromEntries(
  [
    "audio",
    "frequency_penalty",
    "function_call",
    "logit_bias",
    "logprobs",
    "max_completion_tokens",
    "max_tokens",
    "metadata",
    "modalities",
    "n",
    "parallel_tool_calls",
    "prediction",
    "presence_penalty",
    "prompt_cache_retention",
    "reasoning_effort",
    "response_format",
    "safety_identifier",
    "seed",
    "service_tier",
    "stop",
    "store",
    "stream",
    "stream_options",
    "temperature",
    "tool_choice",
    "top_logprobs",
    "top_p",
    "user",
    "verbosity",
    "web_search_options",
  ].map((key) => [key, opt(SETTING)])
);
/**
 * Sampling settings local OpenAI-compatible servers (llama.cpp, vLLM) add to the same request.
 * They change how tokens are drawn, never what the prompt holds.
 */
const LOCAL_SETTINGS: Record<string, MemberRule> = Object.fromEntries(
  [
    "cache_prompt",
    "chat_template_kwargs",
    "dry_allowed_length",
    "dry_base",
    "dry_multiplier",
    "dry_penalty_last_n",
    "ignore_eos",
    "min_p",
    "min_tokens",
    "mirostat",
    "mirostat_eta",
    "mirostat_tau",
    "n_probs",
    "repeat_last_n",
    "repeat_penalty",
    "repetition_penalty",
    "skip_special_tokens",
    "top_k",
    "typical_p",
    "xtc_probability",
    "xtc_threshold",
  ].map((key) => [key, opt(SETTING)])
);

const C_TOOLS = opt(
  list(
    tagged({
      function: members({ function: record(FUNCTION_DEFINITION) }),
      custom: members({ custom: record({ name: NAME, description: opt(STR), format: opt(OPAQUE) }) }),
    })
  )
);
/**
 * H8 (round 9): the legacy `functions` list is checked like a function tool, entry by entry, so a
 * definition without a nonempty name (or with a member no table names) is not understood.
 */
/** OpenAI Chat's deprecated `functions` entries: no `strict`, which only tools' definitions take (Neon T14). */
const LEGACY_FUNCTION_DEFINITION = { name: NAME, parameters: opt(OPAQUE), description: opt(STR) };
const C_FUNCTIONS = opt(list(record(LEGACY_FUNCTION_DEFINITION)));
const chatRequest = (settings: Record<string, MemberRule>): Rule =>
  record({ model: opt(SETTING), messages: list(C_MESSAGE), tools: C_TOOLS, functions: C_FUNCTIONS, prompt_cache_key: opt(STR), ...settings });
const OPENAI_CHAT: Rule = chatRequest(C_SETTINGS);
const LOCAL_CHAT: Rule = chatRequest({ ...C_SETTINGS, ...LOCAL_SETTINGS });

// ---- OpenAI Responses -------------------------------------------------------------------------

const R_INPUT_TEXT = members({ text: STR });
const R_INPUT_IMAGE = members({ image_url: opt(STR), file_id: opt(STR), detail: opt(STR) }, ["image_url", "file_id"]);
const R_INPUT_FILE = members({ file_id: opt(STR), file_data: opt(STR), file_url: opt(STR), filename: opt(STR) }, ["file_id", "file_data", "file_url"]);
const R_PART = tagged({
  input_text: R_INPUT_TEXT,
  input_image: R_INPUT_IMAGE,
  input_file: R_INPUT_FILE,
  input_audio: members({ input_audio: record({ data: STR, format: STR }) }),
  output_text: members({
    text: STR,
    annotations: opt(
      list(
        tagged({
          file_citation: members({ file_id: STR, index: opt(NUM), filename: opt(STR) }),
          url_citation: members({ url: STR, title: opt(STR), start_index: opt(NUM), end_index: opt(NUM) }),
          container_file_citation: members({ container_id: STR, file_id: STR, filename: opt(STR), start_index: opt(NUM), end_index: opt(NUM) }),
          file_path: members({ file_id: STR, index: opt(NUM) }),
        })
      )
    ),
    logprobs: opt(list(OPAQUE)),
  }),
  refusal: members({ refusal: STR }),
});
/** A tool call's output: a string, or a list of input parts. */
const R_TOOL_OUTPUT = content(tagged({ input_text: R_INPUT_TEXT, input_image: R_INPUT_IMAGE, input_file: R_INPUT_FILE }));
/** An item's server status, echoed back when a client replays an earlier output item. */
const R_STATUS = { status: opt(STR) };
/**
 * 9A01: a safety check the API raised on a computer call, and the one the client acknowledges on
 * its output: a nonempty `id`, with an optional `code` and `message`.
 */
const R_SAFETY_CHECK = record({ id: NAME, code: opt(orNull(STR)), message: opt(orNull(STR)) });
/** An input item that is not a message: it never carries a role. */
const item = (spec: Record<string, MemberRule>): ObjectRule =>
  members({ ...spec, ...R_STATUS, role: opt((_buf, _span, path) => `${path} is not allowed on this item`) });
const R_ITEM = tagged(
  {
    message: members({ role: enumOf("user", "assistant", "system", "developer"), content: content(R_PART), id: opt(STR), ...R_STATUS }),
    function_call: item({ call_id: NAME, name: NAME, arguments: STR, id: opt(STR) }),
    function_call_output: item({ call_id: NAME, output: R_TOOL_OUTPUT, id: opt(STR) }),
    custom_tool_call: item({ call_id: NAME, name: NAME, input: STR, id: opt(STR) }),
    custom_tool_call_output: item({ call_id: NAME, output: R_TOOL_OUTPUT, id: opt(STR) }),
    reasoning: item({
      summary: list(tagged({ summary_text: members({ text: STR }) })),
      id: opt(STR),
      encrypted_content: opt(orNull(STR)),
      content: opt(orNull(list(tagged({ reasoning_text: members({ text: STR }) })))),
    }),
    // R16: the opaque item a compacted Responses conversation continues from.
    compaction: item({ encrypted_content: STR, id: opt(STR) }),
    item_reference: item({ id: NAME }),
    local_shell_call: item({
      call_id: NAME,
      action: tagged({ exec: members({ command: list(STR), timeout_ms: opt(orNull(NUM)), working_directory: opt(orNull(STR)), env: opt(orNull(OPAQUE)), user: opt(orNull(STR)) }) }),
      id: opt(STR),
    }),
    local_shell_call_output: item({ id: NAME, output: STR }),
    computer_call: item({ call_id: NAME, action: OPAQUE, id: opt(STR), pending_safety_checks: opt(list(R_SAFETY_CHECK)) }),
    computer_call_output: item({
      call_id: NAME,
      output: tagged({ computer_screenshot: members({ image_url: opt(STR), file_id: opt(STR) }, ["image_url", "file_id"]) }),
      id: opt(STR),
      acknowledged_safety_checks: opt(orNull(list(R_SAFETY_CHECK))),
    }),
    web_search_call: item({ id: NAME, action: opt(OPAQUE) }),
    file_search_call: item({ id: NAME, queries: opt(list(STR)), results: opt(orNull(list(OPAQUE))) }),
    image_generation_call: item({ id: NAME, result: opt(orNull(STR)) }),
    code_interpreter_call: item({ id: NAME, code: opt(orNull(STR)), container_id: opt(STR), outputs: opt(orNull(list(OPAQUE))) }),
    mcp_call: item({
      id: NAME,
      name: NAME,
      server_label: STR,
      arguments: STR,
      output: opt(orNull(STR)),
      error: opt(orNull(STR)),
      approval_request_id: opt(orNull(STR)),
    }),
    mcp_list_tools: item({
      id: NAME,
      server_label: STR,
      tools: list(record({ name: NAME, input_schema: opt(OPAQUE), description: opt(orNull(STR)), annotations: opt(orNull(OPAQUE)) })),
      error: opt(orNull(STR)),
    }),
    mcp_approval_request: item({ id: NAME, name: NAME, server_label: STR, arguments: STR }),
    mcp_approval_response: item({ approval_request_id: NAME, approve: BOOL, id: opt(orNull(STR)), reason: opt(orNull(STR)) }),
  },
  { absent: "message" }
);
const R_WEB_SEARCH = members({ search_context_size: opt(STR), user_location: opt(orNull(OPAQUE)), filters: opt(orNull(OPAQUE)) });
/**
 * Responses built-in tools: valid, but the tool list is then kept as sent. Each needs the members
 * the API requires of it (H8); the optional ones healing knows are typed, the rest are settings.
 */
const R_BUILTIN_TOOLS: Record<string, ObjectRule> = {
  web_search: R_WEB_SEARCH,
  web_search_preview: R_WEB_SEARCH,
  web_search_preview_2025_03_11: R_WEB_SEARCH,
  web_search_2025_08_26: R_WEB_SEARCH,
  file_search: members({ vector_store_ids: list(NAME), max_num_results: opt(NUM), filters: opt(orNull(OPAQUE)), ranking_options: opt(OPAQUE) }),
  computer_use_preview: members({ display_width: NUM, display_height: NUM, environment: STR }),
  code_interpreter: members({
    container: kinds("a container id or an auto container", {
      string: NAME,
      object: tagged({ auto: members({ file_ids: opt(list(STR)), memory_limit: opt(orNull(STR)) }) }),
    }),
  }),
  image_generation: members({
    model: opt(STR),
    size: opt(STR),
    quality: opt(STR),
    background: opt(STR),
    moderation: opt(STR),
    output_format: opt(STR),
    output_compression: opt(NUM),
    partial_images: opt(NUM),
    input_fidelity: opt(orNull(STR)),
    input_image_mask: opt(OPAQUE),
  }),
  local_shell: members({}),
};

/** Responses settings healing never reads. `prompt` is not one: a stored prompt adds instructions. */
const R_SETTINGS: Record<string, MemberRule> = Object.fromEntries(
  [
    "background",
    "conversation",
    "include",
    "max_output_tokens",
    "max_tool_calls",
    "metadata",
    "parallel_tool_calls",
    "previous_response_id",
    "prompt_cache_retention",
    "reasoning",
    "safety_identifier",
    "service_tier",
    "store",
    "stream",
    "stream_options",
    "temperature",
    "text",
    "tool_choice",
    "top_logprobs",
    "top_p",
    "truncation",
    "user",
  ].map((key) => [key, opt(SETTING)])
);

const responsesRequest = (settings: Record<string, MemberRule>): Rule =>
  record({
    model: opt(SETTING),
    input: kinds("a string or a list", { string: ok, array: listItems(R_ITEM) }),
    instructions: opt(orNull(STR)),
    tools: opt(
      list(
        tagged({
          function: members(FUNCTION_DEFINITION),
          custom: members({ name: NAME, description: opt(STR), format: opt(OPAQUE) }),
          mcp: members(
            {
              server_label: NAME,
              server_url: opt(NAME),
              connector_id: opt(NAME),
              server_description: opt(STR),
              authorization: opt(STR),
              headers: opt(orNull(OPAQUE)),
              require_approval: opt(orNull(SETTING)),
              allowed_tools: opt(orNull(SETTING)),
            },
            ["server_url", "connector_id"]
          ),
          ...R_BUILTIN_TOOLS,
        })
      )
    ),
    prompt_cache_key: opt(STR),
    ...settings,
  });
const OPENAI_RESPONSES: Rule = responsesRequest(R_SETTINGS);
const LOCAL_RESPONSES: Rule = responsesRequest({ ...R_SETTINGS, ...LOCAL_SETTINGS });

// ---- Gemini generateContent -------------------------------------------------------------------

/** `fieldName` for `field_name`: Gemini reads a field under either spelling. */
const camelCase = (key: string): string => key.replace(/_(.)/g, (_match, next: string) => next.toUpperCase());
const snakeCase = (key: string): string => key.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`);
/** Optional settings, under both of Gemini's spellings. */
const geminiSettings = (...keys: string[]): Record<string, MemberRule> =>
  Object.fromEntries(keys.flatMap((key) => [...new Set([camelCase(key), snakeCase(key)])].map((k) => [k, opt(SETTING)])));

const G_FUNCTION_CALL = geminiRecord({ name: NAME, args: opt(OPAQUE), id: opt(NAME) });
const G_FUNCTION_RESPONSE = geminiRecord({ name: NAME, response: OPAQUE, id: opt(NAME) });
const G_BLOB = geminiRecord({ data: STR, mimeType: opt(STR), mime_type: opt(STR) }, ["mimeType", "mime_type"]);
const G_FILE = geminiRecord({ fileUri: opt(STR), file_uri: opt(STR), mimeType: opt(STR), mime_type: opt(STR) }, ["fileUri", "file_uri"]);
/** H8 (round 8): code a model ran names its language, which the API requires. */
const G_EXECUTABLE_CODE = geminiRecord({ language: enumOf("PYTHON", "LANGUAGE_UNSPECIFIED"), code: STR });
const G_CODE_RESULT = geminiRecord({ outcome: STR, output: opt(STR) });
/** A part's payloads (camelCase or snake_case spelling): exactly one per part. */
const G_PAYLOADS: Record<string, Rule> = {
  text: STR,
  inlineData: G_BLOB,
  inline_data: G_BLOB,
  fileData: G_FILE,
  file_data: G_FILE,
  functionCall: G_FUNCTION_CALL,
  function_call: G_FUNCTION_CALL,
  functionResponse: G_FUNCTION_RESPONSE,
  function_response: G_FUNCTION_RESPONSE,
  executableCode: G_EXECUTABLE_CODE,
  executable_code: G_EXECUTABLE_CODE,
  codeExecutionResult: G_CODE_RESULT,
  code_execution_result: G_CODE_RESULT,
};
const G_PART = closed(
  {
    ...G_PAYLOADS,
    thought: BOOL,
    thoughtSignature: STR,
    thought_signature: STR,
    videoMetadata: OPAQUE,
    video_metadata: OPAQUE,
  },
  Object.keys(G_PAYLOADS)
);
const G_DECLARATIONS = list(geminiRecord({ name: NAME, description: opt(STR), parameters: opt(OPAQUE), ...geminiSettings("parametersJsonSchema", "response", "responseJsonSchema", "behavior") }));
/** Gemini built-in tools (their settings are opaque); a function declaration group is sorted. */
const G_BUILTIN_TOOLS = [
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
];
const G_SYSTEM = geminiRecord({ role: opt(STR), parts: list(G_PART) });

/**
 * Settings healing never reads. `cachedContent` is not one: content cached on the server comes
 * before the request's own, so the request alone does not say what the prompt is.
 */
const GEMINI_GENERATE_CONTENT: Rule = geminiRecord({
  contents: list(geminiRecord({ role: opt(enumOf("user", "model", "function")), parts: list(G_PART) })),
  systemInstruction: opt(G_SYSTEM),
  system_instruction: opt(G_SYSTEM),
  tools: opt(
    list(
      closed({
        functionDeclarations: G_DECLARATIONS,
        function_declarations: G_DECLARATIONS,
        ...Object.fromEntries(G_BUILTIN_TOOLS.map((key) => [key, OPAQUE])),
      })
    )
  ),
  ...geminiSettings("model", "generationConfig", "safetySettings", "toolConfig", "labels"),
});

// ---- The tables -------------------------------------------------------------------------------

/**
 * Each operation's whole request schema, and the providers it belongs to (null: no healing). A
 * provider listed under `schemas` reads its own variant of the table (a local server's settings).
 */
const OPERATION_SCHEMAS: Record<HealOperation, { schemas: Partial<Record<ProviderKind, Rule>> } | null> = {
  "anthropic.messages": { schemas: { anthropic: ANTHROPIC_MESSAGES } },
  "openai.chat": { schemas: { openai: OPENAI_CHAT, "local-openai": LOCAL_CHAT } },
  "openai.responses": { schemas: { openai: OPENAI_RESPONSES, "local-openai": LOCAL_RESPONSES } },
  "gemini.generateContent": { schemas: { gemini: GEMINI_GENERATE_CONTENT } },
  "openai.completions": null,
  "llamacpp.completion": null,
};

/** Null when the request matches its operation's table; else why it is forwarded as sent. */
function requestProblem(buf: Buffer, rootSpan: JsonSpan, provider: ProviderKind, operation: HealOperation): string | null {
  const table = OPERATION_SCHEMAS[operation];
  if (table === null) return "this operation has no supported healing";
  const schema = table.schemas[provider];
  if (schema === undefined) return "this operation does not belong to the provider";
  return schema(buf, rootSpan, "");
}

/**
 * Whether a validated tool list may be sorted: Anthropic and Gemini lists always; an OpenAI list
 * only when every tool is a function (a built-in or freeform tool keeps the list as sent).
 */
function toolsSortable(buf: Buffer, root: JsonObjectSpans, operation: HealOperation): boolean {
  const toolsSpan = memberOf(root, "tools");
  if (toolsSpan === undefined || !isArrayAt(buf, toolsSpan)) return false;
  const tools = readArray(buf, toolsSpan.start).elements;
  if (tools.length === 0) return false;
  if (operation === "anthropic.messages" || operation === "gemini.generateContent") return true;
  return tools.every((t) => stringAt(buf, memberOf(readObject(buf, t.start), "type")) === "function");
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
   * Pin harness clock lines in system prompts to the baseline turn. Round 6 (M8) made the rule as
   * plain as it can be: a value is pinned only when its WHOLE LINE, trimmed of spaces and tabs, is
   * exactly `<label>: <value>` with nothing else on it: a recognized clock label (`Current time`,
   * `Current UTC`, `Current date and time`, `Today's date`, ...), a colon and a date or time.
   * Bullets, quotes, Markdown emphasis, code marks, a closing `.`, `=` and sentence forms (`Today
   * is ...`) are not clock lines, and a line that the line before or after it could belong to is
   * never pinned (see `startsBlock` and `endsBlock`). Only the value's bytes are replaced, and
   * only when every other character of the text is identical.
   */
  healTimestamps?: boolean;
  /** Baseline raw JSON body from the previous turn in this conversation thread. */
  baselineBody?: string;
}

/** A date, date-time or clock time value, e.g. `2026-12-17`, `2026-12-17T10:00:00Z`, `10:00:00 UTC`. */
const CLOCK_VALUE = String.raw`(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?(?: ?(?:UTC|GMT))?)?|\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?: ?(?:UTC|GMT|Z))?)(?![\d:]|\.\d)`;

/** Field labels harnesses write for the CURRENT clock, followed by `:` (`Current time: ...`). */
const FIELD_LABEL = String.raw`(?:current\s+(?:utc\s+|local\s+|system\s+)?(?:date\s*(?:and|&|/)\s*time|date\s*time|datetime|timestamp|date|time|utc)|today(?:'s|’s)?\s+date)`;

/**
 * A whole clock line, already trimmed of spaces and tabs: `<label>: <value>` and nothing else
 * (`Current time: 17:00`, `Today's date: 2026-12-17`). Anchored at both ends, and the only
 * unbounded runs (`[ \t]*` around the colon) are separated by the colon, so a padded near-miss is
 * rejected in linear time (6A05). Group 1 is the value.
 */
const CLOCK_LINE_RE = new RegExp(String.raw`^${FIELD_LABEL}[ \t]*:[ \t]*(${CLOCK_VALUE})$`, "di");

/**
 * A field line of an environment block: a label of at most six words, a colon, a space and a value
 * (`OS Version: Linux 5.15`, `Is directory a git repo: Yes`). A label with nothing after it
 * (`The header to match:`) introduces the next line, and a colon inside a word (`17:30`,
 * `https://...`) is not a label's, so neither is a field. Words cannot hold a space, so the match
 * is linear.
 */
const FIELD_LINE_RE = /^[A-Za-z][\w'’.-]*(?: [\w'’.-]+){0,5}[ \t]*:[ \t]+\S/;

/** A line that is one opening or closing tag and nothing else; group 1 is the tag's name. */
const TAG_LINE_RE = /^<\/?([A-Za-z][\w.-]{0,40})>$/;

/**
 * Tags that delimit an environment block (`<env>` ... `</env>`), `-` read as `_`. Round 7 (M8):
 * only these make a tag line a boundary. Any other tag line (`<em>`, `<p>`, `<rules>`, `<when>`)
 * says nothing about the text around it: it can wrap the second half of a rule.
 */
const ENV_BLOCK_TAGS = new Set(
  "env env_info environment environment_context environment_details environment_info context metadata runtime_info session_context session_info system_context system_info".split(
    " "
  )
);

const isBlank = (ch: string): boolean => ch === " " || ch === "\t";

/** [start, end) of `text.slice(start, end)` without its leading and trailing spaces and tabs. */
function trimRange(text: string, start: number, end: number): [number, number] {
  while (start < end && isBlank(text[start])) start++;
  while (end > start && isBlank(text[end - 1])) end--;
  return [start, end];
}

/** Nothing, a blank line, or a tag line of an environment block: where a block starts or ends. */
function isBlockBoundary(line: string | undefined): boolean {
  if (line === undefined || line === "") return true;
  const tag = TAG_LINE_RE.exec(line)?.[1];
  return tag !== undefined && ENV_BLOCK_TAGS.has(tag.toLowerCase().replace(/-/g, "_"));
}

/**
 * M8 / N23 (round 7): a clock line is pinned only when the lines around it show that it is a field
 * of an environment block and not half of a wrapped rule (`Escalate only when the header reads` /
 * `Current time: 17:00`, or `Current time: 17:00` / `EST or later requires approval.`).
 *
 * After it, nothing is guessed from how a line begins (any capitalised word, and any field-shaped
 * line such as `EST: escalate`, can complete a time): the line after must be a block boundary, or
 * another clock line that is itself followed that way (see `clockValueSpans`).
 *
 * Before it (`startsBlock`), the line (trimmed) must be a block boundary, a field line of the same
 * block (`OS Version: Linux 5.15`), or a finished sentence: it ends in `.`, `!` or `?`, so the
 * clock line cannot be the rest of it. `Escalate only when the header reads` and `The header to
 * match:` are not finished.
 */
function startsBlock(before: string | undefined): boolean {
  if (isBlockBoundary(before) || FIELD_LINE_RE.test(before as string)) return true;
  const last = (before as string).at(-1);
  return last === "." || last === "!" || last === "?";
}

/** [start, end) of every line of `text`, found in one pass. */
function lineRanges(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const re = /\r\n|[\r\n\u2028\u2029]/g;
  let start = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    out.push([start, m.index]);
    start = m.index + m[0].length;
  }
  out.push([start, text.length]);
  return out;
}

/** Decoded [start, end) of each pinnable clock value in `text`: one per clock line, in order. */
function clockValueSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const lines = lineRanges(text).map(([from, to]) => trimRange(text, from, to));
  const lineAt = (i: number) => text.slice(lines[i][0], lines[i][1]);
  // Bottom up, so each line knows whether what follows it ends the block: nothing follows the
  // last line; above that, a boundary line, or a clock line that is itself followed that way.
  // R15: top down first, the same way: a clock line under a clock line starts a block only when
  // the one above does, so a rule's second line cannot pass because its first line is clock-shaped.
  const isClock = lines.map((_, i) => CLOCK_LINE_RE.test(lineAt(i)));
  const blockStartsAbove: boolean[] = [];
  for (let i = 0; i < lines.length; i++) {
    // S09: a clock line above is a field of the block it belongs to, so it passes on what it was
    // given. It is not asked to look like a field line itself: a valid clock label such as
    // `Current date/time:` or `Today's date:2026-12-17` does not.
    blockStartsAbove.push(i === 0 ? true : isClock[i - 1] ? blockStartsAbove[i - 1] : startsBlock(lineAt(i - 1)));
  }
  let blockEndsBelow = true;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lineAt(i);
    const m = CLOCK_LINE_RE.exec(line);
    const value = m?.indices?.[1];
    if (value !== undefined && blockEndsBelow && blockStartsAbove[i]) {
      spans.push([lines[i][0] + value[0], lines[i][0] + value[1]]);
    }
    blockEndsBelow = isBlockBoundary(line) || (m !== null && blockEndsBelow);
  }
  return spans.reverse();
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

/** One block of system text: its place (and, in a Chat message, its role), and its string. */
interface SystemBlock {
  /** Its place, role and other members (R15 / 8A01): a block whose key differs is another block. */
  key: string;
  /** null when the block is not a string of text: it cannot be compared with a baseline. */
  text: JsonSpan | null;
  /**
   * R15: a message with empty or no content. It holds no text, but it is part of the prompt: the
   * same marker at the same place lets the walk go on, any other block ends it.
   */
  marker?: true;
}

/**
 * S05: how deep a system block's other members may nest and still be compared. Real metadata (a
 * `name`, a `thought`, citations, video offsets) is a few levels deep; a block nested past this
 * cannot be compared, so the walk ends there and no later clock is pinned.
 */
const META_MAX_DEPTH = 64;

/**
 * One JSON value as a stable string, read from its bytes: object keys sorted, whitespace dropped,
 * and every scalar exactly as sent (number spellings, integers beyond 2^53 and string escapes are
 * not parsed, so values the provider may read differently never compare equal). Null when the
 * value cannot be compared: it nests deeper than `META_MAX_DEPTH`, an object names a key twice,
 * or (Gemini) an object carries both spellings of one field (N34). Recursion is bounded by the
 * depth check, so a deeply nested value can never overflow the stack (S05).
 */
function stableJson(buf: Buffer, span: JsonSpan, gemini: boolean, depth: number): string | null {
  const kind = kindAt(buf, span);
  if (kind !== "object" && kind !== "array") return buf.toString("utf8", span.start, span.end);
  if (depth >= META_MAX_DEPTH) return null;
  const out: string[] = [];
  if (kind === "array") {
    for (const el of readArray(buf, span.start).elements) {
      const v = stableJson(buf, el, gemini, depth + 1);
      if (v === null) return null;
      out.push(v);
    }
    return `[${out.join(",")}]`;
  }
  const obj = readObject(buf, span.start);
  if (hasDuplicateKeys(obj) || (gemini && namedTwice(obj, () => false) !== null)) return null;
  for (const m of [...obj.members].sort((a, b) => compareCodeUnit(a.key, b.key))) {
    const v = stableJson(buf, m.value, gemini, depth + 1);
    if (v === null) return null;
    out.push(`${JSON.stringify(m.key)}:${v}`);
  }
  return `{${out.join(",")}}`;
}

/**
 * R15 / 8A01: every member of an object besides `omit` (and, on Anthropic, the `cache_control`
 * breakpoint marker, which does not change what the model reads) as one stable string, so the
 * walk sees a changed `name`, `role`, `thought`, `citations` or part `type` next to an unchanged
 * text. Null when the members cannot be compared (see `stableJson`); such a block ends the walk.
 */
function metaKey(provider: ProviderKind, buf: Buffer, obj: JsonObjectSpans, omit: readonly string[]): string | null {
  const gemini = provider === "gemini";
  if (hasDuplicateKeys(obj) || (gemini && namedTwice(obj, () => false) !== null)) return null;
  const kept: string[] = [];
  for (const m of [...obj.members].sort((a, b) => compareCodeUnit(a.key, b.key))) {
    if (omit.includes(m.key) || (provider === "anthropic" && m.key === "cache_control")) continue;
    const v = stableJson(buf, m.value, gemini, 1);
    if (v === null) return null;
    kept.push(`${JSON.stringify(m.key)}:${v}`);
  }
  return kept.length === 0 ? "" : `{${kept.join(",")}}`;
}

/**
 * The system prompt's blocks in the order the provider reads them, each keyed by its place
 * (`system`, `system.3`, `parts.0`, `instructions`, `messages.2.system`, `messages.2.system.0`),
 * found in ONE walk: each relevant array and element is read once. Only the operation's own
 * fields are read: Chat Completions has leading system/developer messages, the Responses API has
 * `instructions`. A gateway extension of the other name is not part of the operation and is never
 * rewritten. N24: a Chat message's key carries its role (a `developer` message is not the
 * `system` message that stood there before), and content given as a list of text parts is read
 * part by part, like an Anthropic `system` list.
 */
function systemBlocks(provider: ProviderKind, operation: HealOperation, buf: Buffer, root: JsonObjectSpans): SystemBlock[] {
  const out: SystemBlock[] = [];
  const member = (obj: JsonObjectSpans, key: string) => findMember(obj, key)?.value;
  const block = (key: string, span: JsonSpan | undefined) => out.push({ key, text: span && isStringAt(buf, span) ? span : null });
  /** S05: a block whose other members cannot be compared; it holds no text, so the walk ends there. */
  const uncomparable = (key: string) => out.push({ key: `${key}.uncomparable`, text: null });
  const meta = (obj: JsonObjectSpans, omit: readonly string[]) => metaKey(provider, buf, obj, omit);
  /**
   * R15: content with no text, as a marker block. S09: absent, null and an empty list are three
   * different messages to the provider, so each has its own marker (`<key>.absent`, `.null`,
   * `.empty`).
   */
  const marker = (key: string, kind: "absent" | "null" | "empty") => out.push({ key: `${key}.${kind}`, text: null, marker: true });
  /**
   * Each element's `text`, as blocks `<key>.<index>` keyed also by the element's other members.
   * 8A01: an element whose `type` is not "text" offers no text to pin. The walk ends at the first
   * element without text: the prefix ends there, and a later element is never read, so a malformed
   * one cannot cost the pins before it (Neon T14). That includes one naming a key twice, which is
   * uncomparable before any member is read (Neon U13). True when every element held text.
   */
  const parts = (key: string, list: JsonSpan): boolean => {
    const elements = readArray(buf, list.start).elements;
    if (elements.length === 0) marker(key, "empty");
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      if (!isObjectAt(buf, el)) {
        block(`${key}.${i}`, undefined);
        return false;
      }
      const part = readObject(buf, el.start);
      if (hasDuplicateKeys(part)) {
        uncomparable(`${key}.${i}`);
        return false;
      }
      const typeSpan = member(part, "type");
      const textType = typeSpan === undefined || readString(buf, typeSpan) === "text";
      const partMeta = meta(part, ["text"]);
      if (partMeta === null) {
        uncomparable(`${key}.${i}`);
        return false;
      }
      const text = textType ? member(part, "text") : undefined;
      block(`${key}.${i}${partMeta}`, text);
      if (!text || !isStringAt(buf, text)) return false;
    }
    return true;
  };
  /**
   * A string (block `<key>`) or a list of text parts (blocks `<key>.<index>`). True when the walk
   * may go on to the next message: the content ended on text or a marker (U13).
   */
  const content = (key: string, span: JsonSpan | undefined): boolean => {
    if (span === undefined) {
      marker(key, "absent");
      return true;
    }
    if (kindAt(buf, span) === "null") {
      marker(key, "null");
      return true;
    }
    if (isArrayAt(buf, span)) return parts(key, span);
    block(key, span);
    return isStringAt(buf, span);
  };
  if (provider === "anthropic") {
    content("system", member(root, "system"));
    return out;
  }
  if (provider === "gemini") {
    const camel = member(root, "systemInstruction");
    const snake = member(root, "system_instruction");
    // N34: a body with both names does not say which instruction the provider read. A current
    // request like that was refused by its table; a baseline like that offers no blocks to pin to.
    if (camel && snake) return out;
    const si = camel ?? snake;
    if (!si || !isObjectAt(buf, si)) return out;
    const instruction = readObject(buf, si.start);
    const list = member(instruction, "parts");
    // R15: the instruction's own members (its `role`) belong to every block's key.
    if (list && isArrayAt(buf, list)) {
      const instructionMeta = meta(instruction, ["parts"]);
      if (instructionMeta === null) uncomparable("parts");
      else parts(`parts${instructionMeta}`, list);
    }
    return out;
  }
  // OpenAI / local-openai: Responses `instructions`, or Chat Completions leading system/developer messages
  if (operation === "openai.responses") {
    const instructions = member(root, "instructions");
    if (instructions) block("instructions", instructions);
    return out;
  }
  if (operation !== "openai.chat") return out;
  const list = member(root, "messages");
  const messages = list && isArrayAt(buf, list) ? readArray(buf, list.start).elements : [];
  for (let i = 0; i < messages.length; i++) {
    if (!isObjectAt(buf, messages[i])) break;
    const msg = readObject(buf, messages[i].start);
    if (hasDuplicateKeys(msg)) {
      uncomparable(`messages.${i}`);
      break;
    }
    const roleSpan = member(msg, "role");
    const role = roleSpan ? readString(buf, roleSpan) : undefined;
    if (role !== "system" && role !== "developer") break;
    // 8A01: the message's other members (its `name`) belong to its blocks' keys.
    const messageMeta = meta(msg, ["role", "content"]);
    if (messageMeta === null) {
      uncomparable(`messages.${i}.${role}`);
      break;
    }
    if (!content(`messages.${i}.${role}${messageMeta}`, member(msg, "content"))) break;
  }
  return out;
}

/**
 * Byte edits that put `pins` into the string at `span`, or null when one cannot be placed. Only
 * the value's own bytes are replaced; every other byte of the string, escapes included, stays as
 * sent. A value whose bytes are escaped in the current request is not rewritten.
 */
function pinEdits(curr: Buffer, span: JsonSpan, currText: string, pins: Array<{ span: [number, number]; value: string }>): ByteEdit[] | null {
  const offsets = stringUnitOffsets(curr, span);
  // One offset per decoded code unit, or the pins (decoded positions) cannot be placed (N04).
  if (offsets.length !== currText.length + 1) return null;
  const edits: ByteEdit[] = [];
  for (const pin of pins) {
    const start = offsets[pin.span[0]];
    const end = offsets[pin.span[1]];
    // Clock values are plain ASCII; escaped spellings are not rewritten.
    if (curr.toString("latin1", start, end) !== currText.slice(pin.span[0], pin.span[1])) return null;
    edits.push({ start, end, bytes: Buffer.from(pin.value, "utf8") });
  }
  return edits;
}

/**
 * Byte edits that pin each changed clock value in `curr` to the baseline's value.
 *
 * N24: the blocks are compared in the order the provider reads them, and a block is pinned only
 * while everything before it is the same as in the baseline (as sent, or once its own clock is
 * pinned). The first block that has no counterpart at the same place and role, is not text,
 * differs in anything but a clock value, or holds a clock value that cannot be rewritten ends the
 * walk: the cache prefix ends there, and pinning a later block would save nothing and hand the
 * model a stale clock.
 *
 * Neon T09: the same holds in front of the system text. A request on another model shares no cache
 * with the baseline, and Anthropic renders the tools before the system prompt, so tools that differ
 * from the baseline's (per-tool breakpoints aside, in sorted order when this heal sorts them) end the
 * prefix before any clock: nothing is pinned.
 */
function timestampEdits(
  provider: ProviderKind,
  operation: HealOperation,
  curr: Buffer,
  currRoot: JsonObjectSpans,
  baselineBody: string,
  forwardedTools: Buffer | null
): ByteEdit[] {
  // N34: the baseline is read on its own. One whose root cannot be read (not JSON, or a reader that
  // throws) gives no pin at all; it must not stop the other transformations of the current request,
  // which is read outside this guard. A later malformed block (one naming a key twice) does not throw
  // here: the prefix walk ends at it and keeps the eligible pins before it (Neon U13, Astra 12A01).
  let base: Buffer;
  let baseBlocks: SystemBlock[];
  try {
    JSON.parse(baselineBody);
    base = Buffer.from(baselineBody, "utf8");
    const baseStart = skipWs(base, 0);
    if (!isObjectAt(base, { start: baseStart, end: base.length })) return [];
    const baseRoot = readObject(base, baseStart);
    if (hasDuplicateKeys(baseRoot)) return [];
    if (!samePrefixInFront(provider, base, baseRoot, curr, currRoot, forwardedTools)) return [];
    baseBlocks = systemBlocks(provider, operation, base, baseRoot);
  } catch {
    return [];
  }
  // S05: the current request's blocks are read under their own guard too. A block that cannot be
  // read gives no pin; it must not cost the request its tool sorting or cache key.
  let currBlocks: SystemBlock[];
  try {
    currBlocks = systemBlocks(provider, operation, curr, currRoot);
  } catch {
    return [];
  }
  const edits: ByteEdit[] = [];
  for (let k = 0; k < currBlocks.length; k++) {
    const b = baseBlocks[k];
    const c = currBlocks[k];
    if (b === undefined || b.key !== c.key) break;
    if (b.marker === true && c.marker === true) continue;
    if (b.text === null || c.text === null) break;
    const baseText = readString(base, b.text);
    const currText = readString(curr, c.text);
    if (baseText === undefined || currText === undefined) break;
    if (baseText === currText) continue;
    const pins = clockPins(baseText, currText);
    const blockEdits = pins && pins.length > 0 ? pinEdits(curr, c.text, currText, pins) : null;
    if (blockEdits === null) break;
    edits.push(...blockEdits);
  }
  return edits;
}

/**
 * Whether what renders in front of the system text is the same in the baseline as it was sent and
 * the current request as it will be forwarded (see timestampEdits): the model, and on Anthropic the
 * tools. Compared as bytes (Neon U02, Astra 11A01): JSON.parse makes different values equal (an
 * integer past 2^53, `1.0` and `1`, a duplicate key), and the baseline is never re-sorted, since it
 * was forwarded in its own order. Only a tool's own `cache_control` member is left out: a moved
 * breakpoint renders nothing in front of the system text. Anything else that differs, even in
 * spelling alone, gives no pin.
 */
function samePrefixInFront(
  provider: ProviderKind,
  base: Buffer,
  baseRoot: JsonObjectSpans,
  curr: Buffer,
  currRoot: JsonObjectSpans,
  forwardedTools: Buffer | null
): boolean {
  const bytesOf = (buf: Buffer, span: JsonSpan | undefined): Buffer | null => (span ? buf.subarray(span.start, span.end) : null);
  const same = (a: Buffer | null, b: Buffer | null): boolean => (a === null || b === null ? a === b : a.equals(b));
  if (!same(bytesOf(base, findMember(baseRoot, "model")?.value), bytesOf(curr, findMember(currRoot, "model")?.value))) return false;
  if (provider !== "anthropic") return true;
  const baseTools = bytesOf(base, findMember(baseRoot, "tools")?.value);
  if (baseTools === null || forwardedTools === null) return baseTools === forwardedTools;
  if (!isArrayAt(baseTools, { start: 0, end: baseTools.length }) || !isArrayAt(forwardedTools, { start: 0, end: forwardedTools.length })) {
    return baseTools.equals(forwardedTools);
  }
  const toolBytes = (buf: Buffer, el: JsonSpan): Buffer => {
    if (!isObjectAt(buf, el)) return buf.subarray(el.start, el.end);
    const obj = readObject(buf, el.start);
    findMember(obj, "cache_control"); // throws on duplicates: no pin
    const cc = obj.members.findIndex((m) => m.key === "cache_control");
    return cc < 0 ? buf.subarray(el.start, el.end) : withoutMember(buf, obj, cc);
  };
  const b = readArray(baseTools, skipWs(baseTools, 0)).elements;
  const c = readArray(forwardedTools, skipWs(forwardedTools, 0)).elements;
  return b.length === c.length && b.every((el, i) => toolBytes(baseTools, el).equals(toolBytes(forwardedTools, c[i])));
}

/** Throws on any malformed sequence; a byte order mark stays in the text, where JSON refuses it. */
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function healRequestPayload(
  provider: ProviderKind,
  rawBody: Buffer,
  options?: HealOptions
): { body: Buffer; changes: string[]; skipped?: string } {
  const unchanged = { body: rawBody, changes: [] as string[] };
  const skip = (reason: string) => ({ ...unchanged, skipped: reason });
  // N04: every edit is placed by walking the body's bytes beside its decoded text. Bytes that are
  // not UTF-8 decode to replacement characters, the two walks part, and an edit would land on other
  // bytes than the ones compared. Such a body is forwarded as sent.
  let text: string;
  try {
    text = STRICT_UTF8.decode(rawBody);
  } catch {
    return skip("body is not valid UTF-8");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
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
    // H8: validate the whole request against its operation's table before any mutation is queued.
    const problem = requestProblem(rawBody, root, provider, operation);
    if (problem) return skip(problem);

    const edits: ByteEdit[] = [];
    const changes: string[] = [];

    const toolsMember = findMember(root, "tools");
    // The tool list as it will be forwarded: the clock pin compares it with the baseline's (U02).
    let forwardedTools = toolsMember ? rawBody.subarray(toolsMember.value.start, toolsMember.value.end) : null;
    if (options?.sortTools !== false && toolsMember && isArrayAt(rawBody, toolsMember.value)) {
      const toolsArr = readArray(rawBody, toolsMember.value.start);
      // Validated above: every tool is a definition of the operation. Gemini groups are sorted one
      // by one; elsewhere the list is sorted only when every tool is a named function (a built-in
      // tool such as `{"type":"web_search"}` keeps the list as sent).
      if (toolsSortable(rawBody, root, operation)) {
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
            forwardedTools = bytes;
          }
        }
      }
    }

    if (options?.healTimestamps && options.baselineBody) {
      const tsEdits = timestampEdits(provider, operation, rawBody, root, options.baselineBody, forwardedTools);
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
