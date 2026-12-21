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

/**
 * Response ID of one JSON response body or stream event, or null when it carries none. A JSON-array
 * body (a buffered Gemini stream) gives its first chunk's ID, as the stream tracker does (Neon V21).
 */
export function extractResponseId(payload: unknown): string | null {
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const id = extractResponseId(asRecord(item));
      if (id !== null) return id;
    }
    return null;
  }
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
