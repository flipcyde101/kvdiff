import { createHash } from "node:crypto";
import type { ProviderKind } from "../types.js";

export interface ConversationFingerprint {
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
 */
export const FINGERPRINT_VERSION = 3;

/**
 * Comparable history of a request:
 * - messages: rolling hashes over the non-system messages (prefix[i] covers messages 0..i), so
 *   history A is a prefix of history B exactly when B.prefix[A.length - 1] === A's last hash.
 * - prompt: a raw-text completion prompt, compared by prefix.
 */
export type HistoryProof = { kind: "messages"; prefix: string[] } | { kind: "prompt"; text: string };

function rollingPrefix(messages: readonly unknown[], ignore: ReadonlySet<string>): string[] {
  const out: string[] = [];
  let prev = "";
  for (const m of messages) {
    prev = createHash("sha256").update(prev).update(hashValue(stripIgnored(m, ignore))).digest("hex").slice(0, 16);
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
 * prefix of the current one, and the number of leading messages they share. Null when the stored
 * value is missing, of another version or of another shape: nothing is proven.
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
    return { ancestor, shared: ancestor ? 1 : 0, length: 1 };
  }
  return null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isSystemRole(msg: unknown): boolean {
  return isRecord(msg) && (msg.role === "system" || msg.role === "developer");
}

function stripIgnored(value: unknown, ignore: ReadonlySet<string>): unknown {
  if (ignore.size === 0) return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripIgnored(item, ignore));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value)) {
      if (ignore.has(key)) continue;
      out[key] = stripIgnored(value[key], ignore);
    }
    return out;
  }
  return value;
}

function hashValue(value: unknown): string {
  const serialized = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return createHash("sha256").update(serialized, "utf8").digest("hex").slice(0, 16);
}

const ANTHROPIC_IGNORED = new Set(["cache_control"]);
const EMPTY_IGNORED = new Set<string>();

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Claude Code's `metadata.user_id`: `user_<64 hex>_account_<uuid or empty>_session_<uuid>`, whole. */
const CLAUDE_CODE_USER_ID = new RegExp(`^user_[0-9a-f]{64}_account_(?:${UUID})?_session_(${UUID})$`, "i");
const SESSION_UUID = new RegExp(`^${UUID}$`, "i");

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
  return `anthropic-session:${digest.slice(0, 32)}`;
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

  if (!isRecord(parsed)) {
    return { explicitKey: null, firstUserHash: null, systemHash: null, messageCount: 0 };
  }

  const clientKey =
    typeof parsed.prompt_cache_key === "string" && parsed.prompt_cache_key.trim().length > 0
      ? parsed.prompt_cache_key.trim()
      : null;
  // The client's conversation key; Claude Code sends none to Anthropic, so its session stands in.
  const explicitKey = clientKey ?? (provider === "anthropic" ? anthropicSessionKey(parsed.metadata) : null);

  if (provider === "anthropic") {
    const systemHash =
      parsed.system !== undefined ? hashValue(stripIgnored(parsed.system, ANTHROPIC_IGNORED)) : null;
    const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
    const firstUser = msgs.find((m) => isRecord(m) && m.role === "user") ?? msgs[0];
    const firstUserHash =
      firstUser !== undefined ? hashValue(stripIgnored(firstUser, ANTHROPIC_IGNORED)) : null;
    // Breakpoints move every turn, so they are not part of the history.
    const history: HistoryProof = { kind: "messages", prefix: rollingPrefix(msgs, ANTHROPIC_IGNORED) };
    return { explicitKey, firstUserHash, systemHash, messageCount: msgs.length, history };
  }

  if (provider === "gemini") {
    const sys = "systemInstruction" in parsed ? parsed.systemInstruction : parsed.system_instruction;
    const systemHash = sys !== undefined ? hashValue(sys) : null;
    const contents = Array.isArray(parsed.contents) ? parsed.contents : [];
    const firstUserHash = contents.length > 0 ? hashValue(contents[0]) : null;
    const history: HistoryProof = { kind: "messages", prefix: rollingPrefix(contents, EMPTY_IGNORED) };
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
    const firstUserHash = nonSys.length > 0 ? hashValue(stripIgnored(nonSys[0], EMPTY_IGNORED)) : null;
    const history: HistoryProof = { kind: "messages", prefix: rollingPrefix(nonSys, EMPTY_IGNORED) };
    return { explicitKey, firstUserHash, systemHash, messageCount: nonSys.length, history };
  }

  if ("input" in parsed || "instructions" in parsed) {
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
      const history: HistoryProof = { kind: "messages", prefix: rollingPrefix(nonSys, EMPTY_IGNORED) };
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
        history: { kind: "messages", prefix: input.length > 0 ? rollingPrefix([asMessage], EMPTY_IGNORED) : [] },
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
