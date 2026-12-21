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

/**
 * The model part of a Gemini route, as the proxy records generations (GENERATION_ROUTES.gemini in
 * src/proxy/server.ts): `/v1`, `/v1beta`, `/v1beta1` (Vertex AI) or `/v1alpha`, optionally the
 * Vertex AI `projects/<p>/locations/<l>/publishers/google/` segment, then `models/<model>`. Not
 * anchored at the start of the path: a route prefix may come before the API version (N14).
 */
const GEMINI_MODEL_ROUTE = String.raw`(?:^|\/)v1(?:beta1?|alpha)?\/(?:projects\/[^/]+\/locations\/[^/]+\/publishers\/google\/)?models\/([^/:]+)`;
/**
 * A generation: the model route followed by a supported method that ends the path. Detection and
 * model capture share this one matcher, so a route prefix that looks like a model route never names
 * the model (eighth review, B8-02).
 */
const GEMINI_GENERATION = new RegExp(`${GEMINI_MODEL_ROUTE}:(?:streamGenerateContent|generateContent)$`, "i");
/**
 * A model-only path (no generation method): the last model route in it. The greedy lead finds the
 * last place a route starts, so a model segment that is itself a later route's version
 * (`/v1beta1/models/v1/models/<model>`) never hides that route, as a scan of non-overlapping matches
 * would (Astra B9-04).
 */
const GEMINI_MODEL_LAST = new RegExp(`^.*${GEMINI_MODEL_ROUTE}`, "i");

export function extractGeminiModel(urlPath: string): string {
  const cleanPath = urlPath.split("?")[0] || "";
  const generation = GEMINI_GENERATION.exec(cleanPath);
  if (generation) return generation[1]!;
  return GEMINI_MODEL_LAST.exec(cleanPath)?.[1] ?? "gemini-unknown";
}

/** A Gemini generation route (generateContent or streamGenerateContent), with or without a route prefix. */
export function isGeminiGenerationPath(urlPath: string): boolean {
  return GEMINI_GENERATION.test(urlPath.split("?")[0] || "");
}

export function createGeminiUsageAccumulator(): UsageAccumulator {
  let totalPrompt = 0;
  let cacheRead = 0;
  let candidatesTokens = 0;
  let thoughtsTokens = 0;
  let totalTokens: number | undefined;
  let toolUsePromptTokens = 0;
  let sawToolUse = false;
  let sawThoughts = false;
  let sawPrompt = false;
  let sawCandidates = false;
  // Neon V04: a counter Gemini sent invalid, at any point of the response.
  let badPrompt = false;
  let badCacheRead = false;
  let badOutput = false;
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
    if (isInvalidCount(meta.promptTokenCount)) badPrompt = true;
    if (isInvalidCount(meta.cachedContentTokenCount)) badCacheRead = true;
    // Output is read from the candidates and thoughts counts, or what the total leaves over the
    // prompt and the tool-use prompt: an invalid one of them leaves it unknown.
    for (const k of ["candidatesTokenCount", "thoughtsTokenCount", "toolUsePromptTokenCount", "totalTokenCount"]) {
      if (isInvalidCount(meta[k])) badOutput = true;
    }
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
      sawToolUse = true;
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
      // Neon V05: reads larger than the whole prompt contradict it; neither is a measurement.
      const readAbovePrompt = sawPrompt && !badPrompt && cacheRead > totalPrompt;
      const readsReported = cacheRead;
      const reads = readAbovePrompt ? totalPrompt : cacheRead;
      const inputTokens = Math.max(0, totalPrompt - reads);
      // Gemini bills thoughtsTokenCount at the output token rate outside candidatesTokenCount.
      // totalTokenCount = prompt + tool-use prompt + candidates + thoughts.
      let outputTokens = 0;
      let sawOutput = false;
      let conflict: UsageConflict | undefined;
      if (sawCandidates) {
        sawOutput = true;
        outputTokens = candidatesTokens + thoughtsTokens;
        // A total the categories do not add up to leaves output tokens unresolved (N08): the
        // output is not stated as complete, and the conflict is kept.
        if (sawPrompt && totalTokens !== undefined) {
          const explained = totalPrompt + toolUsePromptTokens + candidatesTokens + thoughtsTokens;
          if (totalTokens !== explained) {
            conflict = { code: "TOTAL_TOKENS_UNEXPLAINED", reported: totalTokens, used: explained };
            sawOutput = false;
          }
        }
      } else if (sawPrompt && totalTokens !== undefined) {
        // No candidates count (an empty or blocked answer, or thoughts only): output, thoughts
        // included, is what the total leaves over. A total too small to hold the prompt and the
        // thoughts explains nothing (Neon U07, as above).
        const leftOver = totalTokens - totalPrompt - toolUsePromptTokens;
        if (leftOver < thoughtsTokens) {
          conflict = { code: "TOTAL_TOKENS_UNEXPLAINED", reported: totalTokens, used: totalPrompt + toolUsePromptTokens + thoughtsTokens };
        } else {
          sawOutput = true;
          outputTokens = leftOver;
        }
      }
      // Thoughts alone with no total: the candidates part is unknown, so output stays unreported.
      // Gemini omits cachedContentTokenCount when nothing came from cache, so a reported prompt
      // also reports the cache read, unless it sent an invalid one (Neon V04); there is no separate
      // cache-write counter.
      const promptOk = sawPrompt && !badPrompt;
      const reported = { prompt: promptOk, cacheRead: promptOk && !badCacheRead && !readAbovePrompt, cacheWrite: true, output: sawOutput && !badOutput };
      const result: TokenUsage = {
        inputTokens,
        cacheReadTokens: reads,
        cacheWriteTokens: 0,
        outputTokens,
        totalPromptTokens: totalPrompt,
        usageAvailable: reported.prompt && reported.cacheRead,
        reported,
      };
      if (sawThoughts) result.reasoningTokens = thoughtsTokens;
      // Tool-use prompt tokens are billed as input but are not part of the cached request prefix.
      if (sawToolUse) result.toolUsePromptTokens = toolUsePromptTokens;
      // Gemini reports no cache-write counter; writes are billed inside the prompt tokens.
      result.cacheWriteImplied = true;
      const conflicts: UsageConflict[] = [];
      if (readAbovePrompt) conflicts.push({ code: "CACHE_READ_ABOVE_PROMPT", reported: readsReported, used: totalPrompt });
      if (conflict) conflicts.push(conflict);
      if (conflicts.length > 0) result.conflicts = conflicts;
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
