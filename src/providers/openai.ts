import type { TokenUsage } from "../types.js";
import type { UsageAccumulator } from "./anthropic.js";

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export function createOpenAiUsageAccumulator(): UsageAccumulator {
  let totalPrompt = 0;
  let cacheRead = 0;
  let outputTokens = 0;
  let reasoningTokens: number | undefined;
  let promptMs: number | undefined;
  let promptEvalTokens: number | undefined;
  let sawUsage = false;

  const inspectObject = (obj: Record<string, unknown> | null): void => {
    if (!obj) return;
    const responseObj = asRecord(obj.response);
    const usage = asRecord(obj.usage) ?? asRecord(responseObj?.usage);
    const timings = asRecord(obj.timings);

    if (usage) {
      if (isFiniteNum(usage.prompt_tokens) || isFiniteNum(usage.input_tokens)) {
        sawUsage = true;
      }
      const prompt = num(usage.prompt_tokens) || num(usage.input_tokens);
      if (prompt > 0) totalPrompt = prompt;

      if (isFiniteNum(usage.completion_tokens) || isFiniteNum(usage.output_tokens)) {
        sawUsage = true;
      }
      const out = num(usage.completion_tokens) || num(usage.output_tokens);
      if (out > 0) outputTokens = Math.max(outputTokens, out);

      const promptDetails = asRecord(usage.prompt_tokens_details) ?? asRecord(usage.input_tokens_details);
      if (promptDetails && isFiniteNum(promptDetails.cached_tokens)) {
        sawUsage = true;
      }
      const cached = num(promptDetails?.cached_tokens);
      if (cached > 0) cacheRead = cached;

      const outDetails = asRecord(usage.completion_tokens_details) ?? asRecord(usage.output_tokens_details);
      if (outDetails && isFiniteNum(outDetails.reasoning_tokens)) {
        reasoningTokens = Math.max(reasoningTokens ?? 0, outDetails.reasoning_tokens);
      }
    }

    if (timings) {
      // llama.cpp: prompt_n tokens were evaluated (not cached) in prompt_ms milliseconds.
      if (isFiniteNum(timings.prompt_ms)) promptMs = timings.prompt_ms;
      if (isFiniteNum(timings.prompt_n)) {
        promptEvalTokens = timings.prompt_n;
        sawUsage = true;
      }
      if (isFiniteNum(timings.cache_n)) {
        sawUsage = true;
        cacheRead = Math.max(cacheRead, timings.cache_n);
        if (totalPrompt === 0 && isFiniteNum(timings.prompt_n)) {
          totalPrompt = cacheRead + timings.prompt_n;
        }
      }
    }
  };

  return {
    push(ev: unknown): void {
      inspectObject(asRecord(ev));
    },
    finish(): TokenUsage {
      const inputTokens = Math.max(0, totalPrompt - cacheRead);
      const result: TokenUsage = {
        inputTokens,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: 0,
        outputTokens,
        totalPromptTokens: totalPrompt,
        usageAvailable: sawUsage,
      };
      if (reasoningTokens !== undefined) result.reasoningTokens = reasoningTokens;
      if (promptMs !== undefined) result.promptMs = promptMs;
      if (promptEvalTokens !== undefined) result.promptEvalTokens = promptEvalTokens;
      return result;
    },
  };
}

export function parseOpenAiUsage(bodyOrSseEvents: unknown): TokenUsage {
  const acc = createOpenAiUsageAccumulator();
  if (Array.isArray(bodyOrSseEvents)) {
    for (const ev of bodyOrSseEvents) {
      acc.push(ev);
    }
  } else {
    acc.push(bodyOrSseEvents);
  }
  return acc.finish();
}
