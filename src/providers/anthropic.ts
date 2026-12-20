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

export interface UsageAccumulator {
  push(obj: unknown): void;
  finish(): TokenUsage;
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
  let sawCacheWrite = false;
  let sawOutput = false;

  const applyUsage = (u: AnthropicUsageShape | null | undefined): void => {
    if (!u) return;
    if (typeof u.input_tokens === "number") {
      inputTokens = u.input_tokens;
      sawInput = true;
    }
    if (typeof u.cache_read_input_tokens === "number") {
      cacheReadTokens = u.cache_read_input_tokens;
      sawCacheRead = true;
    }
    if (typeof u.cache_creation_input_tokens === "number") {
      cacheWriteTokens = u.cache_creation_input_tokens;
      sawCacheWrite = true;
    }
    const cc = asRecord(u.cache_creation) as AnthropicCacheCreationShape | null;
    if (cc) {
      if (typeof cc.ephemeral_5m_input_tokens === "number") {
        cacheWrite5mTokens = cc.ephemeral_5m_input_tokens;
        sawCacheWrite = true;
      }
      if (typeof cc.ephemeral_1h_input_tokens === "number") {
        cacheWrite1hTokens = cc.ephemeral_1h_input_tokens;
        sawCacheWrite = true;
      }
      if (cacheWriteTokens === 0 && (cacheWrite5mTokens !== undefined || cacheWrite1hTokens !== undefined)) {
        cacheWriteTokens = (cacheWrite5mTokens ?? 0) + (cacheWrite1hTokens ?? 0);
      }
    }
    if (typeof u.output_tokens === "number") {
      outputTokens = Math.max(outputTokens, u.output_tokens);
      sawOutput = true;
    }
  };

  return {
    push(ev: unknown): void {
      const rec = asRecord(ev);
      if (!rec) return;
      if (rec.type === "message_start") {
        const msg = asRecord(rec.message);
        applyUsage(asRecord(msg?.usage) as AnthropicUsageShape | null);
      } else if (rec.type === "message_delta") {
        applyUsage(asRecord(rec.usage) as AnthropicUsageShape | null);
      } else if (rec.usage) {
        applyUsage(asRecord(rec.usage) as AnthropicUsageShape | null);
      }
    },
    finish(): TokenUsage {
      // The prompt is input + cache reads + cache writes; the cache is measured only when all three were reported.
      const reported = { prompt: sawInput, cacheRead: sawCacheRead, cacheWrite: sawCacheWrite, output: sawOutput };
      const result: TokenUsage = {
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        totalPromptTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
        usageAvailable: sawInput && sawCacheRead && sawCacheWrite,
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
