import { createHash } from "node:crypto";
import type { ProviderKind } from "../types.js";
import { comparableMessage, listWithoutBreakpoints, messageWithoutBreakpoints, systemWithoutBillingLine } from "./anthropic-forms.js";
import { geminiSystemInstruction, nestsDeeperThan } from "./jsonpath.js";

export interface ConversationFingerprint {
  /**
   * What partitions this request's comparisons, always a namespaced hash (never a client's raw
   * value, N15): `anthropic-session:<32 hex>` for a recognized conversation identity (Claude Code's
   * session, with the client's cache key folded in when it sends one), `prompt-cache-key:<32 hex>`
   * for a client `prompt_cache_key` alone (a cache-routing key, not an identity: see
   * identifiesConversation), else null.
   */
  explicitKey: string | null;
  firstUserHash: string | null;
  systemHash: string | null;
  messageCount: number;
  /**
   * OpenAI Responses API `previous_response_id`: the server keeps the history, so this names the
   * parent turn explicitly. Absent or null for every other request shape.
   */
  previousResponseId?: string | null;
  /**
   * The conversation history this request sends (see HistoryProof), so a stored turn can be proven
   * an ancestor of a later request. Absent when the body has no comparable history.
   */
  history?: HistoryProof;
}

/**
 * Version of the fingerprint and history-hash algorithm. Stored per row (fp_version); a row written
 * by another version, or by an older build into a migrated database, is recomputed from its body.
 * 8: a dropped injected key keeps a Responses `conversation` (Neon U01), both Gemini system
 * instruction spellings are read (Neon U14), and a blank conversation id is hashed as given (Astra
 * B11-03).
 */
export const FINGERPRINT_VERSION = 8;

/**
 * Comparable history of a request:
 * - messages: rolling hashes over the non-system messages (prefix[i] covers messages 0..i), so
 *   history A is a prefix of history B exactly when B.prefix[A.length - 1] === A's last hash.
 * - prompt: a raw-text completion prompt, compared by prefix.
 */
export type HistoryProof = { kind: "messages"; prefix: string[] } | { kind: "prompt"; text: string };

function rollingPrefix(messages: readonly unknown[]): string[] {
  const out: string[] = [];
  let prev = "";
  for (const m of messages) {
    prev = createHash("sha256").update(prev).update(hashValue(m)).digest("hex").slice(0, 16);
    out.push(prev);
  }
  return out;
}

/**
 * Compact, versioned storage form of a history proof: "m1:" + 16 hex per message, or
 * "p1:<length>:<hash of the whole prompt>". Null when there is nothing to prove.
 */
export function encodeHistory(h: HistoryProof | undefined): string | null {
  if (!h) return null;
  if (h.kind === "messages") return h.prefix.length > 0 ? `m1:${h.prefix.join("")}` : null;
  return h.text.length > 0 ? `p1:${h.text.length}:${hashValue(h.text)}` : null;
}

/**
 * How a stored history relates to the current request: `ancestor` when the stored history is a
 * prefix of the current one, its `length` and how much of it the two share: in messages, or for a
 * prompt completion in characters (all of the prompt when it is a prefix, else 0: a hash shows no
 * partial overlap). Lengths are compared only among candidates of one shape, so the longest proven
 * ancestor can be told from a shorter one (N33). Null when the stored value is missing, of another
 * version or of another shape: nothing is proven.
 */
export function compareHistory(
  stored: string | null | undefined,
  current: HistoryProof | undefined
): { ancestor: boolean; shared: number; length: number } | null {
  if (!stored || !current) return null;
  if (stored.startsWith("m1:") && current.kind === "messages") {
    const body = stored.slice(3);
    if (body.length === 0 || body.length % 16 !== 0) return null;
    const length = body.length / 16;
    const at = (i: number): string => body.slice(i * 16, i * 16 + 16);
    const cur = current.prefix;
    // Rolling hashes: equal at i means equal at every j < i, so the shared length is a binary search.
    let lo = 0;
    let hi = Math.min(length, cur.length);
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (at(mid - 1) === cur[mid - 1]) lo = mid;
      else hi = mid - 1;
    }
    return { ancestor: lo === length, shared: lo, length };
  }
  if (stored.startsWith("p1:") && current.kind === "prompt") {
    const m = /^p1:(\d+):([0-9a-f]{16})$/.exec(stored);
    if (!m) return null;
    const length = Number(m[1]);
    const ancestor = current.text.length >= length && hashValue(current.text.slice(0, length)) === m[2];
    return { ancestor, shared: ancestor ? length : 0, length };
  }
  return null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isSystemRole(msg: unknown): boolean {
  return isRecord(msg) && (msg.role === "system" || msg.role === "developer");
}

function hashValue(value: unknown): string {
  const serialized = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return createHash("sha256").update(serialized, "utf8").digest("hex").slice(0, 16);
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Claude Code's `metadata.user_id`: `user_<64 hex>_account_<uuid or empty>_session_<uuid>`, whole. */
const CLAUDE_CODE_USER_ID = new RegExp(`^user_[0-9a-f]{64}_account_(?:${UUID})?_session_(${UUID})$`, "i");
const SESSION_UUID = new RegExp(`^${UUID}$`, "i");
const SESSION_NAMESPACE = "anthropic-session:";
const CACHE_KEY_NAMESPACE = "prompt-cache-key:";

/**
 * Conversation key of an Anthropic Messages request from Claude Code's `metadata.user_id`, which
 * names the session (`..._session_<uuid>`, or a JSON object with a `session_id`). Only the session
 * part is read, never the account or device part, and only its hash is kept:
 * `anthropic-session:` + 32 hex of SHA-256, so no identifier of the account or the session itself
 * reaches the database. Null unless the whole value has exactly one of those shapes.
 */
export function anthropicSessionKey(metadata: unknown): string | null {
  if (!isRecord(metadata) || typeof metadata.user_id !== "string") return null;
  const userId = metadata.user_id;
  let session: string | null = CLAUDE_CODE_USER_ID.exec(userId)?.[1] ?? null;
  if (session === null && userId.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(userId);
      // A flat object of strings whose session_id is a UUID; anything else is not this shape.
      if (
        isRecord(parsed) &&
        Object.values(parsed).every((v) => typeof v === "string") &&
        typeof parsed.session_id === "string" &&
        SESSION_UUID.test(parsed.session_id)
      ) {
        session = parsed.session_id;
      }
    } catch {
      return null;
    }
  }
  if (session === null) return null;
  const digest = createHash("sha256").update(`kvdiff:anthropic-session:${session.toLowerCase()}`, "utf8").digest("hex");
  return `${SESSION_NAMESPACE}${digest.slice(0, 32)}`;
}

/**
 * The stored form of a client's `prompt_cache_key`: `prompt-cache-key:` + 32 hex of SHA-256 of the
 * trimmed value. Clients put user, tenant and repository names in that key, so the raw value never
 * reaches the database (N15); the namespace keeps a client value out of the session namespace.
 */
export function promptCacheKeyId(clientKey: string): string {
  const digest = createHash("sha256").update(`kvdiff:prompt-cache-key:${clientKey.trim()}`, "utf8").digest("hex");
  return `${CACHE_KEY_NAMESPACE}${digest.slice(0, 32)}`;
}

/**
 * Whether a fingerprint key names one conversation (a recognized session identity), so a rewritten
 * history may be linked to the turn it compacted. A client `prompt_cache_key` routes a cache and can
 * be shared by a user's or a tenant's every conversation: it partitions ordinary comparisons, which
 * also need a proven ancestor, but links nothing on its own (H4).
 */
export function identifiesConversation(key: string | null | undefined): boolean {
  return typeof key === "string" && /^anthropic-session:[0-9a-f]{32}$/.test(key);
}

/**
 * The fingerprint key of a request (see ConversationFingerprint.explicitKey). A recognized session
 * is always part of it, so two sessions never match whatever cache key they share, and a client
 * cache key sent with it still partitions within the session: a difference in either is a veto.
 */
function conversationKey(provider: ProviderKind, parsed: Record<string, unknown>): string | null {
  const cacheKey =
    typeof parsed.prompt_cache_key === "string" && parsed.prompt_cache_key.trim().length > 0
      ? promptCacheKeyId(parsed.prompt_cache_key)
      : null;
  const clientKey = withServerConversation(provider, parsed.conversation, cacheKey);
  const session = provider === "anthropic" ? anthropicSessionKey(parsed.metadata) : null;
  if (session === null || clientKey === null) return session ?? clientKey;
  const digest = createHash("sha256").update(`kvdiff:session+cache-key:${session}:${clientKey}`, "utf8").digest("hex");
  return `${SESSION_NAMESPACE}${digest.slice(0, 32)}`;
}

/**
 * A Responses `conversation` read one way everywhere (Neon V12, Astra B12-01): undefined when absent
 * or null; the trimmed id when it is `"conv_..."` or `{ "id": "conv_..." }`; any other value, a blank
 * id included, as written (wrapped), so it is compared and hashed as it is (Astra B11-03).
 */
export function responsesConversation(conversation: unknown): string | { value: unknown } | undefined {
  if (conversation === undefined || conversation === null) return undefined;
  const id =
    typeof conversation === "string"
      ? conversation.trim()
      : isRecord(conversation) && typeof conversation.id === "string"
        ? conversation.id.trim()
        : null;
  return id !== null && id.length > 0 ? id : { value: conversation };
}

/**
 * The Responses API `conversation` (`"conv_..."` or `{ "id": "conv_..." }`) attaches a request to a
 * server-side conversation whose items the provider reads before the request's own input. Requests
 * in two server conversations are two conversations whatever their bodies share, so the id is part
 * of the key (Neon T02): a turn of one is never the other's baseline, and --heal-timestamps never
 * pins one with the other's clock. Hashed like a client cache key, which still partitions within
 * it. Any other value present, a blank id included, is hashed as it is, so it partitions too. Not a conversation identity
 * for compaction linking (identifiesConversation): that stays Claude Code's session only.
 */
function withServerConversation(provider: ProviderKind, conversation: unknown, cacheKey: string | null): string | null {
  if (provider === "anthropic" || provider === "gemini") return cacheKey;
  const conv = responsesConversation(conversation);
  if (conv === undefined) return cacheKey;
  const spelled = typeof conv === "string" ? `id:${conv}` : `value:${hashValue(conv.value)}`;
  const digest = createHash("sha256").update(`kvdiff:responses-conversation:${spelled}:${cacheKey ?? ""}`, "utf8").digest("hex");
  return `${CACHE_KEY_NAMESPACE}${digest.slice(0, 32)}`;
}

/**
 * Extracts a lightweight conversation-thread fingerprint from a raw LLM request body.
 * Used to select the right baseline turn across concurrent subagents/background calls
 * while still linking turns across model switches or volatile system prompts.
 */
export function extractConversationFingerprint(
  provider: ProviderKind,
  rawBody: Buffer,
  preParsed?: Record<string, unknown> | null
): ConversationFingerprint {
  let parsed: unknown = preParsed;
  if (parsed === undefined) {
    try {
      parsed = JSON.parse(rawBody.toString("utf8"));
    } catch {
      const prefix = rawBody.subarray(0, 128).toString("utf8");
      return {
        explicitKey: null,
        firstUserHash: prefix.length > 0 ? hashValue(prefix) : null,
        systemHash: null,
        messageCount: 1,
      };
    }
  } else if (parsed === null) {
    const prefix = rawBody.subarray(0, 128).toString("utf8");
    return {
      explicitKey: null,
      firstUserHash: prefix.length > 0 ? hashValue(prefix) : null,
      systemHash: null,
      messageCount: 1,
    };
  }

  // A body nested too deep to walk is fingerprinted like one that is not JSON (N22), also when the
  // caller hands over its parsed form.
  if (nestsDeeperThan(parsed)) return extractConversationFingerprint(provider, rawBody, null);

  if (!isRecord(parsed)) {
    return { explicitKey: null, firstUserHash: null, systemHash: null, messageCount: 0 };
  }

  const explicitKey = conversationKey(provider, parsed);

  if (provider === "anthropic") {
    // Claude Code's billing line follows the first message, so it is not part of what a compaction
    // keeps; it still has to be in its known shape and in front (see systemWithoutBillingLine).
    // Breakpoints move every turn, so they are not part of the system prompt or the history; they
    // are removed only where the Messages API defines them (Neon S13): a key named cache_control in
    // a tool call's arguments or a document is prompt content.
    const systemHash =
      parsed.system !== undefined ? hashValue(listWithoutBreakpoints(systemWithoutBillingLine(parsed.system))) : null;
    // A one-part text list and the equal string are one message to the provider, and Claude Code
    // sends a prompt in one form and then the other (see comparableMessage). The body is unchanged.
    const msgs = (Array.isArray(parsed.messages) ? parsed.messages : []).map((m) => messageWithoutBreakpoints(comparableMessage(m)));
    const firstUser = msgs.find((m) => isRecord(m) && m.role === "user") ?? msgs[0];
    const firstUserHash = firstUser !== undefined ? hashValue(firstUser) : null;
    const history: HistoryProof = { kind: "messages", prefix: rollingPrefix(msgs) };
    return { explicitKey, firstUserHash, systemHash, messageCount: msgs.length, history };
  }

  if (provider === "gemini") {
    const sys = geminiSystemInstruction(parsed);
    const systemHash = sys !== undefined ? hashValue(sys) : null;
    const contents = Array.isArray(parsed.contents) ? parsed.contents : [];
    const firstUserHash = contents.length > 0 ? hashValue(contents[0]) : null;
    const history: HistoryProof = { kind: "messages", prefix: rollingPrefix(contents) };
    return { explicitKey, firstUserHash, systemHash, messageCount: contents.length, history };
  }

  // OpenAI-compatible (Chat Completions, Responses API, /completion)
  if (Array.isArray(parsed.messages)) {
    const msgs = parsed.messages;
    let sysEnd = 0;
    while (sysEnd < msgs.length && isSystemRole(msgs[sysEnd])) {
      sysEnd++;
    }
    const systemHash = sysEnd > 0 ? hashValue(msgs.slice(0, sysEnd)) : null;
    const nonSys = msgs.slice(sysEnd);
    const firstUserHash = nonSys.length > 0 ? hashValue(nonSys[0]) : null;
    const history: HistoryProof = { kind: "messages", prefix: rollingPrefix(nonSys) };
    return { explicitKey, firstUserHash, systemHash, messageCount: nonSys.length, history };
  }

  // A continuation may send neither input nor instructions (a stored prompt, Neon V18).
  const continues = typeof parsed.previous_response_id === "string" && parsed.previous_response_id.length > 0;
  if ("input" in parsed || "instructions" in parsed || continues) {
    const input = parsed.input;
    const sysParts: unknown[] = [];
    if (parsed.instructions !== undefined) {
      sysParts.push(parsed.instructions);
    }
    let sysEnd = 0;
    if (Array.isArray(input)) {
      while (sysEnd < input.length && isSystemRole(input[sysEnd])) {
        sysParts.push(input[sysEnd]);
        sysEnd++;
      }
    }
    const systemHash = sysParts.length > 0 ? hashValue(sysParts) : null;

    if (typeof parsed.previous_response_id === "string" && parsed.previous_response_id.length > 0) {
      return {
        explicitKey,
        firstUserHash: null,
        systemHash,
        messageCount: 1,
        previousResponseId: parsed.previous_response_id,
      };
    }
    if (Array.isArray(input)) {
      const nonSys = input.slice(sysEnd);
      const firstUserHash = nonSys.length > 0 ? hashValue(nonSys[0]) : null;
      const history: HistoryProof = { kind: "messages", prefix: rollingPrefix(nonSys) };
      return { explicitKey, firstUserHash, systemHash, messageCount: nonSys.length, history };
    }
    if (typeof input === "string") {
      // `input: "hi"` is shorthand for one user message; hash it like `[{ role: "user", content: "hi" }]`
      // so a later full-history request of the same conversation links back to it.
      const asMessage = { role: "user", content: input };
      return {
        explicitKey,
        firstUserHash: input.length > 0 ? hashValue(asMessage) : null,
        systemHash,
        messageCount: 1,
        history: { kind: "messages", prefix: input.length > 0 ? rollingPrefix([asMessage]) : [] },
      };
    }
    return { explicitKey, firstUserHash: null, systemHash, messageCount: 0 };
  }

  if (typeof parsed.prompt === "string") {
    const prefix = parsed.prompt.slice(0, 128);
    return {
      explicitKey,
      firstUserHash: prefix.length > 0 ? hashValue(prefix) : null,
      systemHash: null,
      messageCount: 1,
      history: { kind: "prompt", text: parsed.prompt },
    };
  }

  return { explicitKey, firstUserHash: null, systemHash: null, messageCount: 0 };
}
