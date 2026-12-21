import type { TokenUsage } from "../types.js";

interface AnthropicCacheCreationShape {
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
}

interface AnthropicUsageShape {
  input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: AnthropicCacheCreationShape;
  output_tokens?: number;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/**
 * How the provider ended a response, read from its own events and independent of the HTTP
 * transport: a stream can carry a provider error and still end cleanly over HTTP 200.
 */
export interface StreamOutcome {
  /** The provider's terminal event arrived (e.g. Anthropic message_stop, OpenAI [DONE]). */
  terminal: boolean;
  /** Error type or code from a provider error event or error body; null when none was seen. */
  providerError: string | null;
}

export interface UsageAccumulator {
  push(obj: unknown): void;
  finish(): TokenUsage;
  /** Signals the SSE `data: [DONE]` sentinel (OpenAI-compatible streams). */
  markDone(): void;
  outcome(): StreamOutcome;
  /**
   * The number of choices the request asked for (OpenAI n). A multi-choice stream without a
   * terminal event is complete only when that many choices have finished; without it, every
   * choice seen finishing counts.
   */
  expectChoices?(n: number): void;
}

/** First non-empty string among the candidates, for naming a provider error. */
export function errorLabel(...candidates: unknown[]): string {
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
    if (typeof c === "number" && Number.isFinite(c)) return String(c);
  }
  return "error";
}

/**
 * A token counter: finite and not below zero. Anything else (a gateway's -500, NaN) is no count, so
 * the field is unreported and the turn unmeasured, never a measured negative (Neon U07).
 */
export function isCount(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/**
 * A counter the provider sent that is no count (see isCount); `null` and an absent member are
 * simply unreported. Neon V04: such a value makes its measurement unknown for the whole response,
 * whatever a neighbouring alias, bucket or another stream chunk says, never the earlier value.
 */
export function isInvalidCount(v: unknown): boolean {
  return v !== undefined && v !== null && !isCount(v);
}

export function createAnthropicUsageAccumulator(): UsageAccumulator {
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let cacheWrite5mTokens: number | undefined;
  let cacheWrite1hTokens: number | undefined;
  let outputTokens = 0;
  let sawInput = false;
  let sawCacheRead = false;
  // The write count is complete with the aggregate, or with both TTL buckets; one bucket alone is not.
  let sawWriteAggregate = false;
  let saw5m = false;
  let saw1h = false;
  let sawOutput = false;
  // Neon V04: a counter the provider sent invalid, at any point of the response.
  let badInput = false;
  let badCacheRead = false;
  let badCacheWrite = false;
  let badOutput = false;
  let terminal = false;
  let providerError: string | null = null;

  const applyUsage = (u: AnthropicUsageShape | null | undefined): void => {
    if (!u) return;
    if (isInvalidCount(u.input_tokens)) badInput = true;
    if (isInvalidCount(u.cache_read_input_tokens)) badCacheRead = true;
    if (isInvalidCount(u.output_tokens)) badOutput = true;
    // The write count and its TTL split are one measurement: an invalid bucket leaves the split,
    // and with it the price of the writes, unknown even beside a valid aggregate.
    const rawCc = asRecord(u.cache_creation);
    if (
      isInvalidCount(u.cache_creation_input_tokens) ||
      (rawCc && (isInvalidCount(rawCc.ephemeral_5m_input_tokens) || isInvalidCount(rawCc.ephemeral_1h_input_tokens)))
    ) {
      badCacheWrite = true;
    }
    if (isCount(u.input_tokens)) {
      inputTokens = u.input_tokens;
      sawInput = true;
    }
    if (isCount(u.cache_read_input_tokens)) {
      cacheReadTokens = u.cache_read_input_tokens;
      sawCacheRead = true;
    }
    if (isCount(u.cache_creation_input_tokens)) {
      cacheWriteTokens = u.cache_creation_input_tokens;
      sawWriteAggregate = true;
    }
    const cc = asRecord(u.cache_creation) as AnthropicCacheCreationShape | null;
    if (cc) {
      if (isCount(cc.ephemeral_5m_input_tokens)) {
        cacheWrite5mTokens = cc.ephemeral_5m_input_tokens;
        saw5m = true;
      }
      if (isCount(cc.ephemeral_1h_input_tokens)) {
        cacheWrite1hTokens = cc.ephemeral_1h_input_tokens;
        saw1h = true;
      }
      if (!sawWriteAggregate && (saw5m || saw1h)) {
        cacheWriteTokens = (cacheWrite5mTokens ?? 0) + (cacheWrite1hTokens ?? 0);
      }
    }
    if (isCount(u.output_tokens)) {
      outputTokens = Math.max(outputTokens, u.output_tokens);
      sawOutput = true;
    }
  };

  return {
    push(ev: unknown): void {
      const rec = asRecord(ev);
      if (!rec) return;
      if (rec.type === "error") {
        const err = asRecord(rec.error);
        providerError ??= errorLabel(err?.type, err?.message);
        return;
      }
      // message_stop ends a stream. A whole message (a JSON-array body) ends only with its stop_reason
      // and a content list, as the buffered classifier requires (Neon V07).
      const wholeMessage =
        rec.type === "message" && typeof rec.stop_reason === "string" && rec.stop_reason.length > 0 &&
        (rec.content === undefined || Array.isArray(rec.content));
      if (rec.type === "message_stop" || wholeMessage) terminal = true;
      if (rec.type === "message_start") {
        const msg = asRecord(rec.message);
        applyUsage(asRecord(msg?.usage) as AnthropicUsageShape | null);
      } else if (rec.type === "message_delta") {
        applyUsage(asRecord(rec.usage) as AnthropicUsageShape | null);
      } else if (rec.usage) {
        applyUsage(asRecord(rec.usage) as AnthropicUsageShape | null);
      }
    },
    markDone(): void {
      // Anthropic streams have no [DONE] sentinel; message_stop is the terminal event.
    },
    outcome(): StreamOutcome {
      return { terminal: terminal && providerError === null, providerError };
    },
    finish(): TokenUsage {
      // The prompt is input + cache reads + cache writes; the cache is measured only when all three were reported.
      const sawCacheWrite = (sawWriteAggregate || (saw5m && saw1h)) && !badCacheWrite;
      const reported = {
        prompt: sawInput && !badInput,
        cacheRead: sawCacheRead && !badCacheRead,
        cacheWrite: sawCacheWrite,
        output: sawOutput && !badOutput,
      };
      const result: TokenUsage = {
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        totalPromptTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
        usageAvailable: reported.prompt && reported.cacheRead && reported.cacheWrite,
        reported,
      };
      if (cacheWrite5mTokens !== undefined) result.cacheWrite5mTokens = cacheWrite5mTokens;
      if (cacheWrite1hTokens !== undefined) result.cacheWrite1hTokens = cacheWrite1hTokens;
      return result;
    },
  };
}

export function parseAnthropicUsage(bodyOrSseEvents: unknown): TokenUsage {
  const acc = createAnthropicUsageAccumulator();
  if (Array.isArray(bodyOrSseEvents)) {
    for (const ev of bodyOrSseEvents) {
      acc.push(ev);
    }
  } else {
    acc.push(bodyOrSseEvents);
  }
  return acc.finish();
}
