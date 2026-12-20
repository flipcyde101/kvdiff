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

  const explicitKey =
    typeof parsed.prompt_cache_key === "string" && parsed.prompt_cache_key.trim().length > 0
      ? parsed.prompt_cache_key.trim()
      : null;

  if (provider === "anthropic") {
    const systemHash =
      parsed.system !== undefined ? hashValue(stripIgnored(parsed.system, ANTHROPIC_IGNORED)) : null;
    const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
    const firstUser = msgs.find((m) => isRecord(m) && m.role === "user") ?? msgs[0];
    const firstUserHash =
      firstUser !== undefined ? hashValue(stripIgnored(firstUser, ANTHROPIC_IGNORED)) : null;
    return { explicitKey, firstUserHash, systemHash, messageCount: msgs.length };
  }

  if (provider === "gemini") {
    const sys = "systemInstruction" in parsed ? parsed.systemInstruction : parsed.system_instruction;
    const systemHash = sys !== undefined ? hashValue(sys) : null;
    const contents = Array.isArray(parsed.contents) ? parsed.contents : [];
    const firstUserHash = contents.length > 0 ? hashValue(contents[0]) : null;
    return { explicitKey, firstUserHash, systemHash, messageCount: contents.length };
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
    return { explicitKey, firstUserHash, systemHash, messageCount: nonSys.length };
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
      return { explicitKey, firstUserHash, systemHash, messageCount: nonSys.length };
    }
    if (typeof input === "string") {
      // `input: "hi"` is shorthand for one user message; hash it like `[{ role: "user", content: "hi" }]`
      // so a later full-history request of the same conversation links back to it.
      return {
        explicitKey,
        firstUserHash: input.length > 0 ? hashValue({ role: "user", content: input }) : null,
        systemHash,
        messageCount: 1,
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
    };
  }

  return { explicitKey, firstUserHash: null, systemHash: null, messageCount: 0 };
}
