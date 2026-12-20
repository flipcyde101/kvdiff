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

export function extractGeminiModel(urlPath: string): string {
  const cleanPath = urlPath.split("?")[0] || "";
  const match = /\/v1(?:beta)?\/models\/([^/:]+)/i.exec(cleanPath);
  return match?.[1] ?? "gemini-unknown";
}

export function createGeminiUsageAccumulator(): UsageAccumulator {
  let totalPrompt = 0;
  let cacheRead = 0;
  let candidatesTokens = 0;
  let thoughtsTokens = 0;
  let totalTokens: number | undefined;
  let toolUsePromptTokens = 0;
  let sawThoughts = false;
  let sawPrompt = false;
  let sawCandidates = false;
  let terminal = false;
  let providerError: string | null = null;

  const inspectOutcome = (obj: Record<string, unknown>): void => {
    const err = asRecord(obj.error);
    if (err) providerError ??= errorLabel(err.status, err.code, err.message);
    // The last chunk carries a finishReason; a blocked prompt ends with promptFeedback.blockReason.
    if (Array.isArray(obj.candidates)) {
      for (const cand of obj.candidates) {
        const fr = asRecord(cand)?.finishReason;
        if (typeof fr === "string" && fr) terminal = true;
      }
    }
    const blockReason = asRecord(obj.promptFeedback)?.blockReason;
    if (typeof blockReason === "string" && blockReason) terminal = true;
  };

  const inspectObject = (obj: Record<string, unknown> | null): void => {
    if (!obj) return;
    inspectOutcome(obj);
    const meta = asRecord(obj.usageMetadata);
    if (!meta) return;
    if (isFiniteNum(meta.promptTokenCount)) {
      sawPrompt = true;
      totalPrompt = Math.max(totalPrompt, meta.promptTokenCount);
    }
    const c = num(meta.cachedContentTokenCount);
    if (c > 0) cacheRead = Math.max(cacheRead, c);
    if (isFiniteNum(meta.candidatesTokenCount)) {
      sawCandidates = true;
      candidatesTokens = Math.max(candidatesTokens, meta.candidatesTokenCount);
    }
    if (isFiniteNum(meta.thoughtsTokenCount)) {
      sawThoughts = true;
      thoughtsTokens = Math.max(thoughtsTokens, meta.thoughtsTokenCount);
    }
    if (isFiniteNum(meta.toolUsePromptTokenCount)) {
      toolUsePromptTokens = Math.max(toolUsePromptTokens, meta.toolUsePromptTokenCount);
    }
    if (isFiniteNum(meta.totalTokenCount)) totalTokens = Math.max(totalTokens ?? 0, meta.totalTokenCount);
  };

  return {
    push(ev: unknown): void {
      inspectObject(asRecord(ev));
    },
    markDone(): void {
      // Gemini streams have no [DONE] sentinel; the finishReason chunk is terminal.
    },
    outcome(): StreamOutcome {
      return { terminal: terminal && providerError === null, providerError };
    },
    finish(): TokenUsage {
      const inputTokens = Math.max(0, totalPrompt - cacheRead);
      // Gemini bills thoughtsTokenCount at the output token rate outside candidatesTokenCount.
      let outputTokens = candidatesTokens + thoughtsTokens;
      let sawOutput = sawCandidates || sawThoughts;
      if (!sawOutput && sawPrompt && totalTokens !== undefined) {
        // No candidates listed (e.g. an empty or blocked answer): output is what the total leaves over.
        sawOutput = true;
        outputTokens = Math.max(0, totalTokens - totalPrompt - toolUsePromptTokens);
      }
      // Gemini omits cachedContentTokenCount when nothing came from cache, so a reported prompt
      // also reports the cache read; there is no separate cache-write counter.
      const reported = { prompt: sawPrompt, cacheRead: sawPrompt, cacheWrite: true, output: sawOutput };
      const result: TokenUsage = {
        inputTokens,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: 0,
        outputTokens,
        totalPromptTokens: totalPrompt,
        usageAvailable: sawPrompt,
        reported,
      };
      if (sawThoughts) result.reasoningTokens = thoughtsTokens;
      return result;
    },
  };
}

export function parseGeminiUsage(bodyOrSseEvents: unknown): TokenUsage {
  const acc = createGeminiUsageAccumulator();
  if (Array.isArray(bodyOrSseEvents)) {
    for (const ev of bodyOrSseEvents) {
      acc.push(ev);
    }
  } else {
    acc.push(bodyOrSseEvents);
  }
  return acc.finish();
}
