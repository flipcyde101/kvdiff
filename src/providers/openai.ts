import type { TokenUsage } from "../types.js";
import { errorLabel, type StreamOutcome, type UsageAccumulator } from "./anthropic.js";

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
  let cacheN: number | undefined;
  let sawPrompt = false;
  let sawCacheRead = false;
  let sawOutput = false;
  let terminal = false;
  let providerError: string | null = null;

  const inspectOutcome = (obj: Record<string, unknown>): void => {
    const type = typeof obj.type === "string" ? obj.type : "";
    // Chat Completions error frame ({"error":{...}}) or Responses API error event ({"type":"error"})
    const err = asRecord(obj.error);
    if (err && type !== "response.failed") {
      providerError ??= errorLabel(err.type, err.code, err.status, err.message);
    } else if (type === "error") {
      providerError ??= errorLabel(obj.code, obj.type);
    }
    if (type === "response.failed") {
      const respErr = asRecord(asRecord(obj.response)?.error) ?? err;
      providerError ??= errorLabel(respErr?.code, respErr?.type, "response.failed");
    }
    // Responses API terminal events; response.incomplete (e.g. max_output_tokens) still ends cleanly.
    if (type === "response.completed" || type === "response.incomplete") terminal = true;
    // Chat Completions: a finish_reason on any choice ends the generation (usage may follow).
    if (Array.isArray(obj.choices)) {
      for (const choice of obj.choices) {
        const fr = asRecord(choice)?.finish_reason;
        if (typeof fr === "string" && fr) terminal = true;
      }
    }
    // llama.cpp native /completion streams end with stop: true; non-streaming bodies are whole.
    if (obj.stop === true) terminal = true;
    if (obj.object === "chat.completion" || obj.object === "text_completion" || obj.object === "response") {
      if (obj.object !== "response" || obj.status === "completed" || obj.status === "incomplete") terminal = true;
    }
  };

  const inspectObject = (obj: Record<string, unknown> | null): void => {
    if (!obj) return;
    inspectOutcome(obj);
    const responseObj = asRecord(obj.response);
    const usage = asRecord(obj.usage) ?? asRecord(responseObj?.usage);
    const timings = asRecord(obj.timings);

    if (usage) {
      if (isFiniteNum(usage.prompt_tokens) || isFiniteNum(usage.input_tokens)) {
        sawPrompt = true;
        const prompt = num(usage.prompt_tokens) || num(usage.input_tokens);
        if (prompt > 0) totalPrompt = prompt;
      }

      if (isFiniteNum(usage.completion_tokens) || isFiniteNum(usage.output_tokens)) {
        sawOutput = true;
        const out = num(usage.completion_tokens) || num(usage.output_tokens);
        if (out > 0) outputTokens = Math.max(outputTokens, out);
      }

      const promptDetails = asRecord(usage.prompt_tokens_details) ?? asRecord(usage.input_tokens_details);
      if (promptDetails && isFiniteNum(promptDetails.cached_tokens)) {
        sawCacheRead = true;
        if (promptDetails.cached_tokens > 0) cacheRead = promptDetails.cached_tokens;
      }

      const outDetails = asRecord(usage.completion_tokens_details) ?? asRecord(usage.output_tokens_details);
      if (outDetails && isFiniteNum(outDetails.reasoning_tokens)) {
        reasoningTokens = Math.max(reasoningTokens ?? 0, outDetails.reasoning_tokens);
      }
    }

    if (timings) {
      // llama.cpp: prompt_n tokens were evaluated (not cached) in prompt_ms milliseconds;
      // cache_n tokens were reused from the KV cache.
      if (isFiniteNum(timings.prompt_ms)) promptMs = timings.prompt_ms;
      if (isFiniteNum(timings.prompt_n)) promptEvalTokens = timings.prompt_n;
      if (isFiniteNum(timings.cache_n)) {
        sawCacheRead = true;
        cacheN = timings.cache_n;
        cacheRead = Math.max(cacheRead, timings.cache_n);
      }
      if (isFiniteNum(timings.predicted_n) && !sawOutput) {
        sawOutput = true;
        outputTokens = Math.max(outputTokens, timings.predicted_n);
      }
    }
  };

  return {
    push(ev: unknown): void {
      inspectObject(asRecord(ev));
    },
    markDone(): void {
      terminal = true;
    },
    outcome(): StreamOutcome {
      return { terminal: terminal && providerError === null, providerError };
    },
    finish(): TokenUsage {
      // llama.cpp without a usage block: the prompt is known only when both halves were reported.
      if (!sawPrompt && cacheN !== undefined && promptEvalTokens !== undefined) {
        sawPrompt = true;
        totalPrompt = cacheN + promptEvalTokens;
      }
      const inputTokens = Math.max(0, totalPrompt - cacheRead);
      // OpenAI-style usage has no separate cache-write counter; writes are implied, never a gap.
      const reported = { prompt: sawPrompt, cacheRead: sawCacheRead, cacheWrite: true, output: sawOutput };
      const result: TokenUsage = {
        inputTokens,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: 0,
        outputTokens,
        totalPromptTokens: totalPrompt,
        usageAvailable: reported.prompt && reported.cacheRead,
        reported,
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
