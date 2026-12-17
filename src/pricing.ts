import type { ModelRates, ProviderKind, TokenUsage } from "./types.js";

const ZERO_RATES: ModelRates = {
  inputPer1M: 0,
  cacheReadPer1M: 0,
  cacheWritePer1M: 0,
  cacheWrite1hPer1M: 0,
  outputPer1M: 0,
};

const MODEL_PRICING_TABLE: Array<{ match: RegExp; rates: ModelRates }> = [
  // Local / self-hosted provider prefixes always $0 even when proxying cloud-like names
  {
    match: /^(?:local\/|ollama\/|vllm\/)/i,
    rates: ZERO_RATES,
  },
  // Anthropic Claude (check newer 4.5/4.6/5.x pricing before legacy Opus 4 / Haiku 3.5)
  {
    match: /claude-(?:opus-4-[56]|4-[56]-opus|opus-5|fable-5)/i,
    rates: {
      inputPer1M: 5,
      cacheReadPer1M: 0.5,
      cacheWritePer1M: 6.25,
      cacheWrite1hPer1M: 10,
      outputPer1M: 25,
    },
  },
  {
    match: /claude-(?:opus-4|4-opus|3-opus)/i,
    rates: {
      inputPer1M: 15,
      cacheReadPer1M: 1.5,
      cacheWritePer1M: 18.75,
      cacheWrite1hPer1M: 30,
      outputPer1M: 75,
    },
  },
  {
    match: /claude-(?:sonnet-5|sonnet-4|4-sonnet|3-[57]-sonnet)/i,
    rates: {
      inputPer1M: 3,
      cacheReadPer1M: 0.3,
      cacheWritePer1M: 3.75,
      cacheWrite1hPer1M: 6,
      outputPer1M: 15,
    },
  },
  {
    match: /claude-(?:haiku-4-5|4-5-haiku|haiku-5)/i,
    rates: {
      inputPer1M: 1,
      cacheReadPer1M: 0.1,
      cacheWritePer1M: 1.25,
      cacheWrite1hPer1M: 2,
      outputPer1M: 5,
    },
  },
  {
    match: /claude-(?:haiku-4|4-haiku|3-5-haiku|3-haiku)/i,
    rates: {
      inputPer1M: 0.8,
      cacheReadPer1M: 0.08,
      cacheWritePer1M: 1.0,
      cacheWrite1hPer1M: 1.6,
      outputPer1M: 4,
    },
  },
  // OpenAI GPT / o-series / Codex (check mini and codex variants before flagship models)
  {
    match: /(?:^|\/)(?:gpt-5(?:\.\d+)?(?:-[a-z0-9]+)*-mini|gpt-4\.1-mini|gpt-4o-mini|o4-mini|o3-mini|codex-mini)/i,
    rates: { inputPer1M: 0.4, cacheReadPer1M: 0.1, cacheWritePer1M: 0.4, outputPer1M: 1.6 },
  },
  {
    match: /(?:^|\/)(?:gpt-5(?:\.\d+)?-codex|o3|codex)/i,
    rates: { inputPer1M: 2.0, cacheReadPer1M: 0.5, cacheWritePer1M: 2.0, outputPer1M: 8 },
  },
  {
    match: /(?:^|\/)(?:gpt-6(?:\.\d+)?|gpt-5(?:\.\d+)?)(?!.*mini)/i,
    rates: { inputPer1M: 1.25, cacheReadPer1M: 0.125, cacheWritePer1M: 1.25, outputPer1M: 10 },
  },
  {
    match: /(?:^|\/)gpt-4\.1(?!.*mini)/i,
    rates: { inputPer1M: 2.0, cacheReadPer1M: 0.5, cacheWritePer1M: 2.0, outputPer1M: 8 },
  },
  {
    match: /(?:^|\/)gpt-4o(?!.*mini)/i,
    rates: { inputPer1M: 2.5, cacheReadPer1M: 0.625, cacheWritePer1M: 2.5, outputPer1M: 10 },
  },
  // Google Gemini / Antigravity
  {
    match: /gemini-(?:4|3|2\.5)-pro|gemini-4-(?:neon|carbon)/i,
    rates: { inputPer1M: 1.25, cacheReadPer1M: 0.3125, cacheWritePer1M: 1.25, outputPer1M: 10 },
  },
  {
    match: /gemini-(?:4|3|2\.5|2\.0)-flash|gemini-4-(?:hydrogen|argon)/i,
    rates: { inputPer1M: 0.15, cacheReadPer1M: 0.0375, cacheWritePer1M: 0.15, outputPer1M: 0.6 },
  },
  // OSS self-hosted weights (llama.cpp, vLLM, Ollama, mlx-lm)
  {
    match: /(?:qwen|llama|deepseek|mistral|gemma|phi-|codestral)/i,
    rates: ZERO_RATES,
  },
];

export function lookupModelPricingInfo(
  model: string,
  provider?: ProviderKind
): { rates: ModelRates; known: boolean } {
  if (provider === "local-openai") {
    return { rates: ZERO_RATES, known: true };
  }
  const normalized = (model || "").trim();
  if (!normalized) return { rates: ZERO_RATES, known: false };
  for (const entry of MODEL_PRICING_TABLE) {
    if (entry.match.test(normalized)) {
      return { rates: entry.rates, known: true };
    }
  }
  return { rates: ZERO_RATES, known: false };
}

export function lookupModelPricing(model: string, provider?: ProviderKind): ModelRates {
  return lookupModelPricingInfo(model, provider).rates;
}

export interface CostEstimate {
  costUsd: number;
  wastedUsd: number;
  cacheHitRate: number;
  pricingKnown: boolean;
  inputCostUsd: number;
  cacheReadCostUsd: number;
  cacheWriteCostUsd: number;
  outputCostUsd: number;
}

export function estimateCost(
  model: string,
  usage: TokenUsage,
  expectedCacheableTokens = 0,
  options?: { provider?: ProviderKind; ttl1h?: boolean }
): CostEstimate {
  const { rates, known: pricingKnown } = lookupModelPricingInfo(model, options?.provider);
  const totalPrompt =
    usage.totalPromptTokens > 0
      ? usage.totalPromptTokens
      : usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;

  const cacheHitRate = totalPrompt > 0 ? Math.min(1, Math.max(0, usage.cacheReadTokens / totalPrompt)) : 0;

  // Split Anthropic 1h (2.0x) vs 5m (1.25x) cache writes when reported or requested via ttl: "1h"
  const write1hRate = rates.cacheWrite1hPer1M ?? rates.cacheWritePer1M;
  let write1hTokens = 0;
  let write5mTokens = 0;
  if (usage.cacheWrite1hTokens !== undefined || usage.cacheWrite5mTokens !== undefined) {
    write1hTokens = Math.max(0, usage.cacheWrite1hTokens ?? 0);
    write5mTokens = Math.max(
      0,
      usage.cacheWrite5mTokens !== undefined
        ? usage.cacheWrite5mTokens
        : Math.max(0, usage.cacheWriteTokens - write1hTokens)
    );
  } else if (options?.ttl1h && rates.cacheWrite1hPer1M !== undefined) {
    write1hTokens = usage.cacheWriteTokens;
  } else {
    write5mTokens = usage.cacheWriteTokens;
  }

  const inputCostUsd = (usage.inputTokens * rates.inputPer1M) / 1_000_000;
  const cacheReadCostUsd = (usage.cacheReadTokens * rates.cacheReadPer1M) / 1_000_000;
  const cacheWriteCostUsd =
    (write5mTokens * rates.cacheWritePer1M + write1hTokens * write1hRate) / 1_000_000;
  const outputCostUsd = (usage.outputTokens * rates.outputPer1M) / 1_000_000;
  const costUsd = inputCostUsd + cacheReadCostUsd + cacheWriteCostUsd + outputCostUsd;

  let wastedUsd = 0;
  if (expectedCacheableTokens > 0 && rates.inputPer1M > rates.cacheReadPer1M) {
    const missedTokens = Math.max(0, Math.min(expectedCacheableTokens, totalPrompt) - usage.cacheReadTokens);
    const rewrote1h = Math.min(missedTokens, write1hTokens);
    const rewrote5m = Math.min(Math.max(0, missedTokens - rewrote1h), write5mTokens);
    const plainUncachedTokens = Math.max(0, missedTokens - rewrote1h - rewrote5m);
    wastedUsd =
      (rewrote1h * Math.max(0, write1hRate - rates.cacheReadPer1M) +
        rewrote5m * Math.max(0, rates.cacheWritePer1M - rates.cacheReadPer1M) +
        plainUncachedTokens * Math.max(0, rates.inputPer1M - rates.cacheReadPer1M)) /
      1_000_000;
  }

  return {
    costUsd: Number.isFinite(costUsd) ? costUsd : 0,
    wastedUsd: Number.isFinite(wastedUsd) ? wastedUsd : 0,
    cacheHitRate: Number.isFinite(cacheHitRate) ? cacheHitRate : 0,
    pricingKnown,
    inputCostUsd: Number.isFinite(inputCostUsd) ? inputCostUsd : 0,
    cacheReadCostUsd: Number.isFinite(cacheReadCostUsd) ? cacheReadCostUsd : 0,
    cacheWriteCostUsd: Number.isFinite(cacheWriteCostUsd) ? cacheWriteCostUsd : 0,
    outputCostUsd: Number.isFinite(outputCostUsd) ? outputCostUsd : 0,
  };
}
