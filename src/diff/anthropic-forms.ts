/**
 * Two ways an Anthropic Messages request can send what the provider reads as the same prompt, as
 * Claude Code does (checked with 2.1.332):
 * - A message's content as a plain string, or as a list holding one text part with that text: the
 *   Messages API renders a string as one text part. Claude Code sends a typed prompt as the list
 *   while it is the newest message and as the string in every later request.
 * - Its billing line, system[0] = `x-anthropic-billing-header: cc_version=<version>; cc_entrypoint=<name>;`
 *   whose value follows the first message, so it changes when a compaction rewrites that message.
 *
 * These helpers give the comparable form of a value for linking a request to its parent and for the
 * comparisons a diagnosis rests on. They never produce bytes that are stored or forwarded: callers
 * hash or compare the result and keep the request as sent.
 */

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** A copy of `v` without its own `key`, or `v` itself when it has none. No prototype (N35). */
function withoutKey(v: unknown, key: string): unknown {
  if (!isRecord(v) || !Object.prototype.hasOwnProperty.call(v, key)) return v;
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(v)) if (k !== key) out[k] = v[k];
  return out;
}

/** A copy of record `v` with `key` set to `value`, keys in their order. No prototype (N35). */
function withKey(v: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(v)) out[k] = k === key ? value : v[k];
  return out;
}

const withoutBreakpoint = (v: unknown): unknown => withoutKey(v, "cache_control");

/**
 * An Anthropic message without its breakpoints where the Messages API defines them: on the message,
 * on its content blocks and on the blocks of a tool_result's content. A key named cache_control
 * anywhere else (a tool call's arguments, a document's text) is prompt content (T01). Every
 * comparison of Anthropic messages uses this one rule (Neon S13).
 */
export function messageWithoutBreakpoints(m: unknown): unknown {
  const msg = withoutBreakpoint(m);
  if (!isRecord(msg) || !Array.isArray(msg.content)) return msg;
  const content = msg.content.map((block) => {
    const b = withoutBreakpoint(block);
    return isRecord(b) && b.type === "tool_result" && Array.isArray(b.content) ? withKey(b, "content", b.content.map(withoutBreakpoint)) : b;
  });
  return withKey(msg, "content", content);
}

/** Anthropic tools or system blocks without their breakpoints (on each listed item only, R04). */
export function listWithoutBreakpoints(v: unknown): unknown {
  return Array.isArray(v) ? v.map(withoutBreakpoint) : v;
}

/** A text part with nothing but its text (cache_control is a breakpoint, not prompt). */
function plainTextPart(part: unknown): string | null {
  if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") return null;
  for (const k of Object.keys(part)) if (k !== "type" && k !== "text" && k !== "cache_control") return null;
  return part.text;
}

/**
 * The message as compared: when its content is a list of exactly one plain text part, the same
 * message with that text as its content (key order kept). Any other value is returned unchanged.
 */
export function comparableMessage(message: unknown): unknown {
  if (!isRecord(message) || !Array.isArray(message.content) || message.content.length !== 1) return message;
  const text = plainTextPart(message.content[0]);
  if (text === null) return message;
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(message)) out[k] = k === "content" ? text : message[k];
  return out;
}

/**
 * The billing line's known shape, whole: `cc_version=` first (a three-part version, optionally with
 * a hex build suffix), then `key=value;` pairs. Anything else in front of the system prompt, this
 * prefix with free text included, is system prompt like any other.
 */
const BILLING_LINE =
  /^x-anthropic-billing-header: cc_version=\d+\.\d+\.\d+(?:\.[0-9a-f]+)?;(?: [a-z][a-z0-9_]*=[A-Za-z0-9._-]+;)*$/;

/** system[0] is Claude Code's billing line: a text block with only `type` and `text`, in the shape above. */
export function hasBillingLine(system: unknown): boolean {
  if (!Array.isArray(system) || system.length === 0) return false;
  const block = system[0];
  if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return false;
  if (Object.keys(block).some((k) => k !== "type" && k !== "text")) return false;
  return BILLING_LINE.test(block.text);
}

/** The system prompt without its billing line, when system[0] is one (see hasBillingLine); else unchanged. */
export function systemWithoutBillingLine(system: unknown): unknown {
  return hasBillingLine(system) ? (system as unknown[]).slice(1) : system;
}
