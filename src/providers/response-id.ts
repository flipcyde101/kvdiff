/**
 * Provider response IDs, used to link OpenAI Responses API continuations (`previous_response_id`)
 * to the turn that produced the parent response.
 *
 * - OpenAI Responses: `{ id: "resp_..." }`; streams carry it in `response.created` /
 *   `response.completed` events as `{ response: { id } }`.
 * - OpenAI Chat Completions: `{ id: "chatcmpl-..." }` on the body and on every stream chunk.
 * - Anthropic Messages: `{ id: "msg_..." }`; streams carry it in `message_start` as `{ message: { id } }`.
 * - Gemini: `{ responseId }` on the body and on stream chunks.
 */

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function idOf(rec: Record<string, unknown> | null): string | null {
  if (!rec) return null;
  if (typeof rec.id === "string" && rec.id.length > 0) return rec.id;
  if (typeof rec.responseId === "string" && rec.responseId.length > 0) return rec.responseId;
  return null;
}

/** Response ID of one JSON response body or stream event, or null when it carries none. */
export function extractResponseId(payload: unknown): string | null {
  const rec = asRecord(payload);
  if (!rec) return null;
  return idOf(asRecord(rec.response)) ?? idOf(asRecord(rec.message)) ?? idOf(rec);
}

/** Keeps the first response ID seen in a stream; constant memory. */
export class ResponseIdTracker {
  private id: string | null = null;

  push(event: unknown): void {
    if (this.id === null) this.id = extractResponseId(event);
  }

  get responseId(): string | null {
    return this.id;
  }
}
