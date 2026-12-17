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
  let sawThoughts = false;
  let sawUsage = false;

  const inspectObject = (obj: Record<string, unknown> | null): void => {
    if (!obj) return;
    const meta = asRecord(obj.usageMetadata);
    if (!meta) return;
    sawUsage = true;
    const p = num(meta.promptTokenCount);
    const c = num(meta.cachedContentTokenCount);
    const o = num(meta.candidatesTokenCount);
    if (typeof meta.thoughtsTokenCount === "number" && Number.isFinite(meta.thoughtsTokenCount)) {
      sawThoughts = true;
      thoughtsTokens = Math.max(thoughtsTokens, meta.thoughtsTokenCount);
    }
    if (p > 0) totalPrompt = Math.max(totalPrompt, p);
    if (c > 0) cacheRead = Math.max(cacheRead, c);
    if (o > 0) candidatesTokens = Math.max(candidatesTokens, o);
  };

  return {
    push(ev: unknown): void {
      inspectObject(asRecord(ev));
    },
    finish(): TokenUsage {
      const inputTokens = Math.max(0, totalPrompt - cacheRead);
      // Gemini bills thoughtsTokenCount at the output token rate outside candidatesTokenCount.
      const outputTokens = candidatesTokens + thoughtsTokens;
      const result: TokenUsage = {
        inputTokens,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: 0,
        outputTokens,
        totalPromptTokens: totalPrompt,
        usageAvailable: sawUsage,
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
