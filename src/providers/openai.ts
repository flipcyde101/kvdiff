import type { TokenUsage, UsageConflict } from "../types.js";
import { errorLabel, isCount, isInvalidCount, type StreamOutcome, type UsageAccumulator } from "./anthropic.js";

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function num(v: unknown): number {
  return isCount(v) ? v : 0;
}

/** A counter (see isCount): a negative or non-finite one is unreported (Neon U07). */
const isFiniteNum = isCount;

export function createOpenAiUsageAccumulator(): UsageAccumulator {
  let totalPrompt = 0;
  let cacheRead = 0;
  let outputTokens = 0;
  let reasoningTokens: number | undefined;
  let promptMs: number | undefined;
  let promptEvalTokens: number | undefined;
  let cacheN: number | undefined;
  /** llama.cpp timings.predicted_n: cumulative over a stream, so the last value counts. */
  let timingPredicted: number | undefined;
  let cacheWrite = 0;
  let sawCacheWrite = false;
  /** Choice indexes seen and finished: a multi-choice generation ends when every choice has finished. */
  const choicesSeen = new Set<number>();
  const choicesFinished = new Set<number>();
  /** Choices the request asked for (n), when the caller knows it. */
  let expectedChoices = 1;
  /** expectChoices() named the request's choice count, so an index at or past it is no choice. */
  let choicesKnown = false;
  let sawPrompt = false;
  let sawCacheRead = false;
  let sawOutput = false;
  // Neon V04: a counter the provider sent invalid, at any point of the response.
  let badPrompt = false;
  let badCacheRead = false;
  let badCacheWrite = false;
  let badOutput = false;
  let terminal = false;
  /** The chat/completions [DONE] sentinel arrived (see outcome()). */
  let done = false;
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
    // A cancelled response did not complete: a provider error, as for the buffered object with
    // status "cancelled" (N30), not a stream that was cut off.
    if (type === "response.cancelled" || type === "response.canceled") providerError ??= "response.cancelled";
    // Responses API terminal events; response.incomplete (e.g. max_output_tokens) still ends cleanly.
    if (type === "response.completed" || type === "response.incomplete") terminal = true;
    // Chat Completions and legacy completions: each choice ends with a finish_reason (usage may
    // follow). Streamed legacy completions use object "text_completion" on every chunk, so the
    // object type alone says nothing; a multi-choice (n > 1) generation ends with its last choice.
    if (Array.isArray(obj.choices)) {
      for (const choice of obj.choices) {
        const rec = asRecord(choice);
        if (!rec) continue;
        // A choice without an index member is the first; any other index must be a whole number from
        // 0, and below the requested count when one is known (Neon V07). Anything else is no choice.
        const index = rec.index === undefined ? 0 : rec.index;
        if (typeof index !== "number" || !Number.isInteger(index) || index < 0) continue;
        if (choicesKnown && index >= expectedChoices) continue;
        choicesSeen.add(index);
        if (typeof rec.finish_reason === "string" && rec.finish_reason) choicesFinished.add(index);
      }
    }
    // llama.cpp native /completion streams end with stop: true; non-streaming bodies are whole.
    if (obj.stop === true) terminal = true;
    // A whole Responses object ends with its terminal status and an output list. A chat.completion
    // object ends like any chunk, by its choices' finish_reason (Neon V07).
    if (obj.object === "response" && (obj.status === "completed" || obj.status === "incomplete")) {
      if (obj.output === undefined || Array.isArray(obj.output)) terminal = true;
    }
  };

  const inspectObject = (obj: Record<string, unknown> | null): void => {
    if (!obj) return;
    inspectOutcome(obj);
    const responseObj = asRecord(obj.response);
    const usage = asRecord(obj.usage) ?? asRecord(responseObj?.usage);
    const timings = asRecord(obj.timings);

    if (usage) {
      // Neon V04: an invalid alias is not masked by a valid one, and the latest valid value counts,
      // a 0 included (the final chunk of a stream is the provider's own total).
      if (isInvalidCount(usage.prompt_tokens) || isInvalidCount(usage.input_tokens)) badPrompt = true;
      if (isFiniteNum(usage.prompt_tokens) || isFiniteNum(usage.input_tokens)) {
        sawPrompt = true;
        totalPrompt = isFiniteNum(usage.prompt_tokens) ? usage.prompt_tokens : num(usage.input_tokens);
      }

      if (isInvalidCount(usage.completion_tokens) || isInvalidCount(usage.output_tokens)) badOutput = true;
      if (isFiniteNum(usage.completion_tokens) || isFiniteNum(usage.output_tokens)) {
        sawOutput = true;
        const out = isFiniteNum(usage.completion_tokens) ? usage.completion_tokens : num(usage.output_tokens);
        outputTokens = Math.max(outputTokens, out);
      }

      const promptDetails = asRecord(usage.prompt_tokens_details) ?? asRecord(usage.input_tokens_details);
      if (promptDetails && isInvalidCount(promptDetails.cached_tokens)) badCacheRead = true;
      if (promptDetails && isFiniteNum(promptDetails.cached_tokens)) {
        sawCacheRead = true;
        cacheRead = promptDetails.cached_tokens;
      }
      // An explicit cache-write count (part of the prompt tokens), where the usage carries one.
      if (isInvalidCount(promptDetails?.cache_write_tokens) || isInvalidCount(usage.cache_write_input_tokens)) badCacheWrite = true;
      const writeCount = isFiniteNum(promptDetails?.cache_write_tokens)
        ? promptDetails?.cache_write_tokens
        : usage.cache_write_input_tokens;
      if (isFiniteNum(writeCount)) {
        sawCacheWrite = true;
        cacheWrite = Math.max(0, writeCount);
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
      if (isInvalidCount(timings.prompt_n)) badPrompt = true;
      if (isInvalidCount(timings.cache_n)) badCacheRead = true;
      if (isInvalidCount(timings.predicted_n)) badOutput = true;
      if (isFiniteNum(timings.prompt_n)) promptEvalTokens = timings.prompt_n;
      if (isFiniteNum(timings.cache_n)) {
        sawCacheRead = true;
        cacheN = timings.cache_n;
        cacheRead = Math.max(cacheRead, timings.cache_n);
      }
      if (isFiniteNum(timings.predicted_n)) timingPredicted = timings.predicted_n;
    }
  };

  return {
    push(ev: unknown): void {
      inspectObject(asRecord(ev));
    },
    markDone(): void {
      done = true;
    },
    expectChoices(n: number): void {
      if (Number.isInteger(n) && n > 1) {
        expectedChoices = n;
        choicesKnown = true;
      }
    },
    outcome(): StreamOutcome {
      // Every choice seen has finished, and as many choices as the request asked for were seen (M3).
      const choicesDone =
        choicesSeen.size >= expectedChoices && [...choicesSeen].every((i) => choicesFinished.has(i));
      // [DONE] ends the stream, but not a generation that never produced every requested choice:
      // a default single-choice request needs choice evidence too (a usage-only chunk is none, M3).
      const doneWithChoices = done && choicesSeen.size >= expectedChoices;
      return { terminal: (terminal || choicesDone || doneWithChoices) && providerError === null, providerError };
    },
    finish(): TokenUsage {
      // llama.cpp without a usage block: output is the last cumulative predicted_n.
      if (!sawOutput && timingPredicted !== undefined) {
        sawOutput = true;
        outputTokens = timingPredicted;
      }
      // llama.cpp without a usage block: the prompt is known only when both halves were reported.
      if (!sawPrompt && cacheN !== undefined && promptEvalTokens !== undefined) {
        sawPrompt = true;
        totalPrompt = cacheN + promptEvalTokens;
      }
      // Neon V05: reads larger than the whole prompt contradict it; neither is a measurement.
      const readAbovePrompt = sawPrompt && !badPrompt && cacheRead > totalPrompt;
      const readsReported = cacheRead;
      const reads = readAbovePrompt ? totalPrompt : cacheRead;
      const writes = Math.min(cacheWrite, Math.max(0, totalPrompt - reads));
      const inputTokens = Math.max(0, totalPrompt - reads - writes);
      // Without a write count, writes are inside the prompt tokens (implied, never a gap); a model
      // with a write premium is then priced with CACHE_WRITE_UNREPORTED (see estimateCost).
      // An invalid write count is neither a count nor a sign that writes are implied (Neon V04).
      const reported = {
        prompt: sawPrompt && !badPrompt,
        cacheRead: sawCacheRead && !badCacheRead && !readAbovePrompt,
        cacheWrite: !badCacheWrite,
        output: sawOutput && !badOutput,
      };
      const result: TokenUsage = {
        inputTokens,
        cacheReadTokens: reads,
        cacheWriteTokens: writes,
        outputTokens,
        totalPromptTokens: totalPrompt,
        usageAvailable: reported.prompt && reported.cacheRead && reported.cacheWrite,
        reported,
      };
      if (!sawCacheWrite && !badCacheWrite) result.cacheWriteImplied = true;
      // An explicit write count larger than the prompt left after reads cannot all be writes, and
      // which counter is wrong is unknown: keep both values, and treat the write counter as
      // unreported so neither the price nor the cache measurement is stated as exact (R11).
      const conflicts: UsageConflict[] = [];
      if (readAbovePrompt) conflicts.push({ code: "CACHE_READ_ABOVE_PROMPT", reported: readsReported, used: totalPrompt });
      if (sawCacheWrite && cacheWrite > writes && !readAbovePrompt) {
        conflicts.push({ code: "CACHE_WRITE_ABOVE_PROMPT", reported: cacheWrite, used: writes });
        result.reported = { ...reported, cacheWrite: false };
        result.usageAvailable = false;
      }
      if (conflicts.length > 0) result.conflicts = conflicts;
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
