import { diagnoseCacheBreak } from "../../src/diff/diagnose.js";
import type { BaselineRelation, CacheBreakKind, CacheDiagnosis, GenerationStatus, ProviderKind, TokenUsage, TurnRecord } from "../../src/types.js";

/** Counters of a prompt of `prompt` tokens with `read` of them from the cache, all reported by the provider. */
export const reportedUsage = (prompt: number, read: number, extra: Partial<TokenUsage> = {}): TokenUsage => ({
  inputTokens: prompt - read,
  cacheReadTokens: read,
  cacheWriteTokens: 0,
  outputTokens: 100,
  totalPromptTokens: prompt,
  usageAvailable: true,
  reported: { prompt: true, cacheRead: true, cacheWrite: true, output: true },
  ...extra,
});

export interface TurnOptions {
  provider?: ProviderKind;
  model?: string;
  usage?: TokenUsage;
  kind?: CacheBreakKind;
  wastedUsd?: number | null;
  wastedTokens?: number;
  generationStatus?: GenerationStatus;
  diagnosis?: Partial<CacheDiagnosis>;
}

/** A turn ready to record with KvStore: the first is a first turn, later ones are healthy hits unless `opts` says otherwise. */
export function turnToRecord(sessionId: string, turnIndex: number, opts: TurnOptions = {}): Omit<TurnRecord, "id"> {
  const u = opts.usage ?? reportedUsage(10_000, turnIndex === 1 ? 0 : 9_000);
  return {
    sessionId,
    turnIndex,
    timestampMs: 1_766_000_000_000 + turnIndex * 1_000,
    provider: opts.provider ?? "openai",
    endpoint: "/v1/chat/completions",
    model: opts.model ?? "gpt-5.4",
    statusCode: 200,
    latencyMs: 30,
    healed: false,
    healChanges: [],
    usage: u,
    costUsd: null,
    generationStatus: opts.generationStatus,
    diagnosis: {
      kind: opts.kind ?? (turnIndex === 1 ? "FIRST_TURN" : "NONE"),
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "",
      wastedUsd: opts.wastedUsd === undefined ? 0 : opts.wastedUsd,
      wastedTokens: opts.wastedTokens ?? 0,
      cacheHitRate: u.totalPromptTokens > 0 ? u.cacheReadTokens / u.totalPromptTokens : 0,
      ...opts.diagnosis,
    },
    rawRequestBody: `{"messages":[{"role":"user","content":"${turnIndex}"}]}`,
  };
}

/** A recorded turn 3 with this request, to compare the next request with. */
export function baselineTurn(
  provider: ProviderKind,
  model: string,
  body: unknown,
  usage: TokenUsage,
  relation: BaselineRelation | "none" = "predecessor"
): TurnRecord {
  return {
    id: 1,
    sessionId: "s",
    turnIndex: 3,
    timestampMs: 1_700_000_000_000,
    requestStartedMs: 1_700_000_000_000 - 300,
    provider,
    endpoint: "/v1/x",
    model,
    statusCode: 200,
    latencyMs: 300,
    healed: false,
    healChanges: [],
    usage,
    costUsd: 0.1,
    diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "ok", wastedUsd: 0, cacheHitRate: 0.9 },
    rawRequestBody: JSON.stringify(body),
    ...(relation !== "none" ? { baselineRelation: relation } : {}),
  };
}

/** The diagnosis of a request sent 19 seconds after the baseline turn and answered a second later. */
export function diagnoseNext(provider: ProviderKind, model: string, baseline: TurnRecord, curr: unknown, usage: TokenUsage) {
  return diagnoseCacheBreak({
    provider,
    prevTurn: baseline,
    currBody: Buffer.from(JSON.stringify(curr), "utf8"),
    currModel: model,
    currTimestampMs: baseline.timestampMs + 20_000,
    currRequestStartMs: baseline.timestampMs + 19_000,
    currUsage: usage,
  });
}
