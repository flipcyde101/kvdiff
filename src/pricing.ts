import type { CostStatus, CostUncertaintyReason, ModelRates, ProviderKind, TokenUsage } from "./types.js";
import { costMeasured, effectivePromptTokens } from "./usage.js";

/**
 * Date the rate table below was last checked against each provider's official pricing page.
 * Every price is USD per 1M tokens at the provider's standard (non-batch, non-priority,
 * global-routing) tier. Rates change: re-verify every family and bump this date together.
 */
export const PRICING_AS_OF = "2026-12-20";

/** Official rate cards the table was read from on PRICING_AS_OF. */
export const PRICING_SOURCES = {
  anthropic: "https://platform.claude.com/docs/en/about-claude/pricing",
  openai: "https://developers.openai.com/api/docs/pricing",
  // Redirects to https://aistudio.google.com/docs/pricing (Standard paid tier).
  gemini: "https://ai.google.dev/gemini-api/docs/pricing",
} as const;

type PricedProvider = keyof typeof PRICING_SOURCES;

export type PricingTier = "standard" | "long-context" | "local" | "unknown";

interface RateTier {
  rates: ModelRates;
  /** Prompt-length tier: requests whose prompt exceeds `aboveTokens` pay these rates for every token. */
  longContext?: { aboveTokens: number; rates: ModelRates };
}

interface PricingFamily extends RateTier {
  /** Stable identifier reported to callers, e.g. "anthropic/claude-sonnet-4-5". */
  id: string;
  provider: PricedProvider;
  /** Exact model IDs (lower case) billed at this family's rates. */
  ids: string[];
  /** Also accept `<id>-YYYYMMDD` (Anthropic, pre-4.6 generation) or `<id>-YYYY-MM-DD` (OpenAI) snapshots. */
  snapshots?: "anthropic-dated" | "openai-dated";
  /** Dated snapshots only: the bare ID is not a documented alias for this family. */
  datedOnly?: boolean;
  /** A price change the provider has already announced, effective from this UTC instant. */
  scheduled?: { effectiveFrom: string } & RateTier;
}

const ZERO_RATES: ModelRates = {
  inputPer1M: 0,
  cacheReadPer1M: 0,
  cacheWritePer1M: 0,
  cacheWrite1hPer1M: 0,
  outputPer1M: 0,
};

/** Anthropic row: base input, 5-minute write, 1-hour write, cache hit, output (all as printed). */
function claude(input: number, write5m: number, write1h: number, cacheRead: number, output: number): ModelRates {
  return { inputPer1M: input, cacheReadPer1M: cacheRead, cacheWritePer1M: write5m, cacheWrite1hPer1M: write1h, outputPer1M: output };
}

/**
 * OpenAI / Gemini row: input, cached input, output and, where the page lists one, an explicit
 * cache-write price (OpenAI 30-minute write). Without one, writes are billed as ordinary input.
 */
function tokenRates(input: number, cachedInput: number, output: number, cacheWrite?: number): ModelRates {
  return { inputPer1M: input, cacheReadPer1M: cachedInput, cacheWritePer1M: cacheWrite ?? input, outputPer1M: output };
}

// Anthropic: https://platform.claude.com/docs/en/about-claude/pricing (Claude API, global routing).
// Cache writes: 5m = 1.25x and 1h = 2x base input; hits 0.1x except Fable/Mythos 5.1+ (0.025x) and
// Opus/Sonnet 5.5 (0.05x). Every value below is copied from the page, not derived.
// Model IDs: https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions
// (dateless IDs from the 4.6 generation on; `claude-{name}-{major}-{minor}-{YYYYMMDD}` before it).
// Bedrock (`anthropic.` / `global.anthropic.`) and Vertex (`@YYYYMMDD`) IDs are priced by AWS and
// Google, so they deliberately stay unknown. US-only `inference_geo` (1.1x) is not modelled.
// Not on the page and therefore unknown: Claude 3.x (Haiku 3, Haiku 3.5, Sonnet 3.7, Opus 3).
const ANTHROPIC_FAMILIES: PricingFamily[] = [
  { id: "anthropic/claude-fable-5-2", provider: "anthropic", ids: ["claude-fable-5-2", "claude-mythos-5-2"], rates: claude(8, 10, 16, 0.2, 40) },
  { id: "anthropic/claude-fable-5-1", provider: "anthropic", ids: ["claude-fable-5-1", "claude-mythos-5-1"], rates: claude(10, 12.5, 20, 0.25, 50) },
  { id: "anthropic/claude-fable-5", provider: "anthropic", ids: ["claude-fable-5", "claude-mythos-5"], rates: claude(10, 12.5, 20, 1, 50) },
  { id: "anthropic/claude-opus-5-5", provider: "anthropic", ids: ["claude-opus-5-5"], rates: claude(4, 5, 8, 0.2, 20) },
  {
    id: "anthropic/claude-opus-4-6-to-5",
    provider: "anthropic",
    ids: ["claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6"],
    rates: claude(5, 6.25, 10, 0.5, 25),
  },
  { id: "anthropic/claude-opus-4-5", provider: "anthropic", ids: ["claude-opus-4-5"], snapshots: "anthropic-dated", rates: claude(5, 6.25, 10, 0.5, 25) },
  {
    id: "anthropic/claude-opus-4-and-4-1",
    provider: "anthropic",
    ids: ["claude-opus-4-1", "claude-opus-4"],
    snapshots: "anthropic-dated",
    datedOnly: true,
    rates: claude(15, 18.75, 30, 1.5, 75),
  },
  { id: "anthropic/claude-sonnet-5-5", provider: "anthropic", ids: ["claude-sonnet-5-5"], rates: claude(2, 2.5, 4, 0.1, 10) },
  // Sonnet 5's $2 / $10 introductory price became the standard price (page footnote 3).
  { id: "anthropic/claude-sonnet-5", provider: "anthropic", ids: ["claude-sonnet-5"], rates: claude(2, 2.5, 4, 0.2, 10) },
  { id: "anthropic/claude-sonnet-4-6", provider: "anthropic", ids: ["claude-sonnet-4-6"], rates: claude(3, 3.75, 6, 0.3, 15) },
  { id: "anthropic/claude-sonnet-4-5", provider: "anthropic", ids: ["claude-sonnet-4-5"], snapshots: "anthropic-dated", rates: claude(3, 3.75, 6, 0.3, 15) },
  { id: "anthropic/claude-sonnet-4", provider: "anthropic", ids: ["claude-sonnet-4"], snapshots: "anthropic-dated", datedOnly: true, rates: claude(3, 3.75, 6, 0.3, 15) },
  {
    id: "anthropic/claude-haiku-5-5",
    provider: "anthropic",
    ids: ["claude-haiku-5-5"],
    // Priced by prompt length; the prompt counts input, cache reads and cache writes.
    rates: claude(0.1, 0.125, 0.2, 0.01, 0.5),
    longContext: { aboveTokens: 100_000, rates: claude(0.5, 0.625, 1, 0.05, 2.5) },
  },
  { id: "anthropic/claude-haiku-4-5", provider: "anthropic", ids: ["claude-haiku-4-5"], snapshots: "anthropic-dated", rates: claude(1, 1.25, 2, 0.1, 5) },
];

// OpenAI: https://developers.openai.com/api/docs/pricing (Standard tier, text tokens).
// "Long" rates apply to every input and output token of a request with more than 272,000 input
// tokens (cached input included). Where the page lists a 30-minute cache write it is used as the
// write rate; the 12-hour write is not modelled. Rows showing "-" for cached input (the -pro
// models) bill cached tokens at the full input rate. Regional processing (+10%) is not modelled.
// Not on the page and therefore unknown: gpt-5, gpt-5-mini, gpt-5-nano, gpt-5(.1/.2)-codex,
// codex-mini, o3, o3-mini, o4-mini.
const OPENAI_LONG_ABOVE = 272_000;
const OPENAI_FAMILIES: PricingFamily[] = [
  {
    id: "openai/gpt-6.3-astra",
    provider: "openai",
    // gpt-6.2-astra is not on the page; it stays unknown rather than borrowing 6.3's rates.
    ids: ["gpt-6.3-astra"],
    rates: tokenRates(8, 0.4, 40, 10),
    longContext: { aboveTokens: OPENAI_LONG_ABOVE, rates: tokenRates(16, 0.8, 60, 20) },
  },
  {
    id: "openai/gpt-6-astra",
    provider: "openai",
    ids: ["gpt-6-astra"],
    rates: tokenRates(10, 1, 50, 12.5),
    longContext: { aboveTokens: OPENAI_LONG_ABOVE, rates: tokenRates(20, 2, 75, 25) },
  },
  {
    id: "openai/gpt-6.2-sol",
    provider: "openai",
    ids: ["gpt-6.2-sol", "gpt-6.1-sol"],
    rates: tokenRates(2, 0.1, 10, 2.5),
    longContext: { aboveTokens: OPENAI_LONG_ABOVE, rates: tokenRates(4, 0.2, 15, 5) },
  },
  {
    id: "openai/gpt-6-sol",
    provider: "openai",
    ids: ["gpt-6-sol"],
    rates: tokenRates(2, 0.2, 10, 2.5),
    longContext: { aboveTokens: OPENAI_LONG_ABOVE, rates: tokenRates(4, 0.4, 15, 5) },
  },
  {
    id: "openai/gpt-6.1-terra",
    provider: "openai",
    ids: ["gpt-6.1-terra"],
    rates: tokenRates(1, 0.05, 5, 1.25),
    longContext: { aboveTokens: OPENAI_LONG_ABOVE, rates: tokenRates(2, 0.1, 7.5, 2.5) },
  },
  {
    id: "openai/gpt-6-luna",
    provider: "openai",
    ids: ["gpt-6-luna"],
    rates: tokenRates(0.1, 0.01, 0.5, 0.125),
    longContext: { aboveTokens: OPENAI_LONG_ABOVE, rates: tokenRates(0.2, 0.02, 0.75, 0.25) },
  },
  {
    id: "openai/gpt-5.6-sol",
    provider: "openai",
    ids: ["gpt-5.6-sol"],
    rates: tokenRates(5, 0.5, 30, 6.25),
    longContext: { aboveTokens: OPENAI_LONG_ABOVE, rates: tokenRates(10, 1, 45, 12.5) },
  },
  {
    id: "openai/gpt-5.6-terra",
    provider: "openai",
    ids: ["gpt-5.6-terra"],
    rates: tokenRates(2, 0.2, 12, 2.5),
    longContext: { aboveTokens: OPENAI_LONG_ABOVE, rates: tokenRates(4, 0.4, 18, 5) },
  },
  {
    id: "openai/gpt-5.6-luna",
    provider: "openai",
    ids: ["gpt-5.6-luna"],
    rates: tokenRates(0.2, 0.02, 1.2, 0.25),
    longContext: { aboveTokens: OPENAI_LONG_ABOVE, rates: tokenRates(0.4, 0.04, 1.8, 0.5) },
  },
  {
    id: "openai/gpt-5.5",
    provider: "openai",
    ids: ["gpt-5.5"],
    rates: tokenRates(5, 0.5, 30),
    longContext: { aboveTokens: OPENAI_LONG_ABOVE, rates: tokenRates(10, 1, 45) },
  },
  // chat-latest is listed in the specialized table without a long-context column.
  { id: "openai/chat-latest", provider: "openai", ids: ["chat-latest"], rates: tokenRates(5, 0.5, 30) },
  {
    id: "openai/gpt-5.5-pro",
    provider: "openai",
    ids: ["gpt-5.5-pro", "gpt-5.4-pro"],
    rates: tokenRates(30, 30, 180),
    longContext: { aboveTokens: OPENAI_LONG_ABOVE, rates: tokenRates(60, 60, 270) },
  },
  {
    id: "openai/gpt-5.4",
    provider: "openai",
    ids: ["gpt-5.4"],
    rates: tokenRates(2.5, 0.25, 15),
    longContext: { aboveTokens: OPENAI_LONG_ABOVE, rates: tokenRates(5, 0.5, 22.5) },
  },
  { id: "openai/gpt-5.4-mini", provider: "openai", ids: ["gpt-5.4-mini"], rates: tokenRates(0.75, 0.075, 4.5) },
  { id: "openai/gpt-5.4-nano", provider: "openai", ids: ["gpt-5.4-nano"], rates: tokenRates(0.2, 0.02, 1.25) },
  { id: "openai/gpt-5.3-codex", provider: "openai", ids: ["gpt-5.3-codex"], rates: tokenRates(1.75, 0.175, 14) },
  { id: "openai/gpt-5.2", provider: "openai", ids: ["gpt-5.2"], rates: tokenRates(1.75, 0.175, 14) },
  { id: "openai/gpt-5.2-pro", provider: "openai", ids: ["gpt-5.2-pro"], rates: tokenRates(21, 21, 168) },
  { id: "openai/gpt-5.1", provider: "openai", ids: ["gpt-5.1", "gpt-5-search-api"], rates: tokenRates(1.25, 0.125, 10) },
  { id: "openai/gpt-4.1", provider: "openai", ids: ["gpt-4.1"], snapshots: "openai-dated", rates: tokenRates(2, 0.5, 8) },
  { id: "openai/gpt-4.1-mini", provider: "openai", ids: ["gpt-4.1-mini"], snapshots: "openai-dated", rates: tokenRates(0.4, 0.1, 1.6) },
  { id: "openai/gpt-4o", provider: "openai", ids: ["gpt-4o"], snapshots: "openai-dated", rates: tokenRates(2.5, 1.25, 10) },
  { id: "openai/gpt-4o-mini", provider: "openai", ids: ["gpt-4o-mini"], snapshots: "openai-dated", rates: tokenRates(0.15, 0.075, 0.6) },
];

// Gemini: https://ai.google.dev/gemini-api/docs/pricing (redirects to aistudio.google.com/docs/pricing),
// Standard paid tier, text/image/video input (audio input is priced higher on some models and is
// not distinguished here). Context-cache writes bill as ordinary input; hourly cache storage is
// not modelled. Not on the page and therefore unknown: gemini-2.5-pro, gemini-2.5-flash,
// gemini-2.0-flash and its -lite, gemini-4-argon.
const GEMINI_4_WRITE_PREMIUM_FROM = "2027-01-12T00:00:00Z";
const GEMINI_FAMILIES: PricingFamily[] = [
  // Gemini 4 cache writes cost 1.25x input from 2027-01-12 (UTC assumed); before that they bill as input.
  {
    id: "gemini/gemini-4-carbon",
    provider: "gemini",
    ids: ["gemini-4-carbon"],
    rates: tokenRates(4, 0.2, 20),
    scheduled: { effectiveFrom: GEMINI_4_WRITE_PREMIUM_FROM, rates: tokenRates(4, 0.2, 20, 5) },
  },
  {
    id: "gemini/gemini-4-neon",
    provider: "gemini",
    ids: ["gemini-4-neon"],
    rates: tokenRates(3, 0.15, 15),
    scheduled: { effectiveFrom: GEMINI_4_WRITE_PREMIUM_FROM, rates: tokenRates(3, 0.15, 15, 3.75) },
  },
  {
    id: "gemini/gemini-4-hydrogen",
    provider: "gemini",
    ids: ["gemini-4-hydrogen", "gemini-helium"],
    rates: tokenRates(1.5, 0.075, 7.5),
    scheduled: { effectiveFrom: GEMINI_4_WRITE_PREMIUM_FROM, rates: tokenRates(1.5, 0.075, 7.5, 1.875) },
  },
  {
    id: "gemini/gemini-3.8-flash",
    provider: "gemini",
    ids: ["gemini-3.8-flash", "gemini-3.6-flash"],
    // "through December 31, 2026" / "starting January 1, 2027"; the page names no time zone, UTC assumed.
    rates: tokenRates(0.75, 0.075, 3.75),
    scheduled: { effectiveFrom: "2027-01-01T00:00:00Z", rates: tokenRates(1.5, 0.15, 7.5) },
  },
  { id: "gemini/gemini-3.5-flash-lite", provider: "gemini", ids: ["gemini-3.5-flash-lite"], rates: tokenRates(0.3, 0.03, 2.5) },
  {
    id: "gemini/gemini-3.1-pro-preview",
    provider: "gemini",
    ids: ["gemini-3.1-pro-preview", "gemini-3.1-pro-preview-customtools"],
    rates: tokenRates(2, 0.2, 12),
    longContext: { aboveTokens: 200_000, rates: tokenRates(4, 0.4, 18) },
  },
  { id: "gemini/gemini-3.1-flash-lite", provider: "gemini", ids: ["gemini-3.1-flash-lite"], rates: tokenRates(0.25, 0.025, 1.5) },
  { id: "gemini/gemini-3-flash-preview", provider: "gemini", ids: ["gemini-3-flash-preview"], rates: tokenRates(0.5, 0.05, 3) },
  { id: "gemini/gemini-2.5-flash-lite", provider: "gemini", ids: ["gemini-2.5-flash-lite"], rates: tokenRates(0.1, 0.01, 0.4) },
];

const PRICING_FAMILIES: PricingFamily[] = [...ANTHROPIC_FAMILIES, ...OPENAI_FAMILIES, ...GEMINI_FAMILIES];

const EXACT_INDEX = new Map<string, PricingFamily>();
const ALL_IDS = new Set<string>();
for (const family of PRICING_FAMILIES) {
  for (const id of family.ids) {
    if (ALL_IDS.has(id)) throw new Error(`[kvdiff] duplicate pricing id ${id}`);
    ALL_IDS.add(id);
    if (!family.datedOnly) EXACT_INDEX.set(id, family);
  }
}

/** Self-hosted routing prefixes: always $0, even in front of a cloud-looking model name. */
const LOCAL_PREFIX = /^(?:local|ollama|vllm)\//i;

const SNAPSHOT_PATTERNS: Record<NonNullable<PricingFamily["snapshots"]>, RegExp> = {
  "anthropic-dated": /^(.+)-(\d{4})(\d{2})(\d{2})$/,
  "openai-dated": /^(.+)-(\d{4})-(\d{2})-(\d{2})$/,
};

/** A snapshot suffix must be a real calendar date (no `9999-99-99` or February 30th). */
function isCalendarDate(y: string, m: string, d: string): boolean {
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  if (year < 2000 || month < 1 || month > 12 || day < 1) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function findFamily(modelId: string): PricingFamily | undefined {
  // Gemini's REST resource name ("models/gemini-…") is the same model as the bare ID.
  const id = modelId.startsWith("models/gemini-") ? modelId.slice("models/".length) : modelId;
  const exact = EXACT_INDEX.get(id);
  if (exact) return exact;
  for (const [kind, pattern] of Object.entries(SNAPSHOT_PATTERNS)) {
    const m = pattern.exec(id);
    if (!m || !isCalendarDate(m[2], m[3], m[4])) continue;
    const family = PRICING_FAMILIES.find((f) => f.snapshots === kind && f.ids.includes(m[1]));
    if (family) return family;
  }
  return undefined;
}

export interface ModelPricingInfo {
  rates: ModelRates;
  /** True when the model has a verified rate (or is local inference at $0). */
  known: boolean;
  /** Stable pricing family ID, or null when unknown or local. */
  family: string | null;
  tier: PricingTier;
  /** Official page the rate was read from (null for local or unknown models). */
  source: string | null;
  asOf: string;
}

export interface PricingLookupOptions {
  /** Prompt size of the request (input + cache reads + cache writes); selects prompt-length tiers. */
  promptTokens?: number;
  /** Request time in epoch ms; selects announced price changes. Defaults to now. */
  atMs?: number;
}

export function lookupModelPricingInfo(
  model: string,
  provider?: ProviderKind,
  options: PricingLookupOptions = {}
): ModelPricingInfo {
  const base = { asOf: PRICING_AS_OF };
  const normalized = (model || "").trim().toLowerCase();
  if (provider === "local-openai" || LOCAL_PREFIX.test(normalized)) {
    return { ...base, rates: ZERO_RATES, known: true, family: null, tier: "local", source: null };
  }
  const found = normalized ? findFamily(normalized) : undefined;
  // A model reached through another provider's API (a gateway or compatibility endpoint) is billed
  // by that provider, so the family's list price does not apply.
  const family = found && (provider === undefined || provider === found.provider) ? found : undefined;
  if (!family) {
    return { ...base, rates: ZERO_RATES, known: false, family: null, tier: "unknown", source: null };
  }

  const atMs = options.atMs ?? Date.now();
  const schedule: RateTier =
    family.scheduled && atMs >= Date.parse(family.scheduled.effectiveFrom) ? family.scheduled : family;
  const prompt = options.promptTokens ?? 0;
  const long = schedule.longContext && prompt > schedule.longContext.aboveTokens ? schedule.longContext : undefined;
  return {
    ...base,
    rates: long ? long.rates : schedule.rates,
    known: true,
    family: family.id,
    tier: long ? "long-context" : "standard",
    source: PRICING_SOURCES[family.provider],
  };
}

/**
 * Whether a turn's dollar cost can be stated. Local inference is a real $0 whatever the usage
 * says; otherwise the usage must carry every billed counter and the model a verified rate.
 */
export function costStatusFor(model: string, provider: ProviderKind | undefined, usage: TokenUsage): CostStatus {
  const info = lookupModelPricingInfo(model, provider);
  if (info.tier === "local") return "local";
  if (!costMeasured(usage)) return "unmeasured";
  return info.known ? "priced" : "unpriced";
}

/** Priced and local turns have a cost; unpriced, unmeasured and legacy turns do not. */
export function isCostAvailable(status: CostStatus | undefined): boolean {
  return status === "priced" || status === "local";
}

export function lookupModelPricing(model: string, provider?: ProviderKind, options?: PricingLookupOptions): ModelRates {
  return lookupModelPricingInfo(model, provider, options).rates;
}

export type { CostUncertaintyReason };

/**
 * Reconcile Anthropic's per-TTL cache-write split with the aggregate creation count so no billed
 * token is dropped in either direction. `defaultTo1h` bills unexplained tokens at the 1h rate
 * (the request asked for `ttl: "1h"`); otherwise they use the 5m default.
 */
export function reconcileCacheWriteSplit(
  usage: Pick<TokenUsage, "cacheWriteTokens" | "cacheWrite5mTokens" | "cacheWrite1hTokens">,
  defaultTo1h = false
): { write5mTokens: number; write1hTokens: number; reasons: CostUncertaintyReason[] } {
  // A NaN, infinite or negative counter is no count: absent, not 0 (Neon T10).
  const count = (v: number | undefined): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const total = count(usage.cacheWriteTokens) ?? 0;
  const b5 = count(usage.cacheWrite5mTokens);
  const b1 = count(usage.cacheWrite1hTokens);
  const has5m = b5 !== undefined;
  const has1h = b1 !== undefined;
  if (!has5m && !has1h) {
    return defaultTo1h
      ? { write5mTokens: 0, write1hTokens: total, reasons: [] }
      : { write5mTokens: total, write1hTokens: 0, reasons: [] };
  }
  const w5 = b5 ?? 0;
  const w1 = b1 ?? 0;
  const sum = w5 + w1;
  if (sum > total) {
    return { write5mTokens: w5, write1hTokens: w1, reasons: ["CACHE_WRITE_SPLIT_ABOVE_TOTAL"] };
  }
  const rest = total - sum;
  if (rest === 0) return { write5mTokens: w5, write1hTokens: w1, reasons: [] };
  if (!has1h) return { write5mTokens: w5, write1hTokens: rest, reasons: ["CACHE_WRITE_SPLIT_INFERRED"] };
  if (!has5m) return { write5mTokens: rest, write1hTokens: w1, reasons: ["CACHE_WRITE_SPLIT_INFERRED"] };
  return defaultTo1h
    ? { write5mTokens: w5, write1hTokens: w1 + rest, reasons: ["CACHE_WRITE_SPLIT_BELOW_TOTAL"] }
    : { write5mTokens: w5 + rest, write1hTokens: w1, reasons: ["CACHE_WRITE_SPLIT_BELOW_TOTAL"] };
}

export interface CostEstimate {
  costUsd: number;
  wastedUsd: number;
  cacheHitRate: number;
  pricingKnown: boolean;
  /** Pricing family used, or null for local/unknown models. */
  pricingFamily: string | null;
  pricingTier: PricingTier;
  pricingAsOf: string;
  /** True when the estimate rests on an assumption (see uncertainReasons). */
  uncertain: boolean;
  uncertainReasons: CostUncertaintyReason[];
  /**
   * Prompt size the estimate bills and selects its prompt-length tier with: the larger of the
   * reported prompt and input + cache reads + reconciled cache writes. Hit rate uses it too.
   */
  billedPromptTokens: number;
  /** Cache-write tokens billed at the 5-minute (default TTL) rate after reconciliation. */
  billedCacheWrite5mTokens: number;
  /** Cache-write tokens billed at the 1-hour rate after reconciliation. */
  billedCacheWrite1hTokens: number;
  inputCostUsd: number;
  cacheReadCostUsd: number;
  cacheWriteCostUsd: number;
  outputCostUsd: number;
}

/** Counters every usage has: an invalid one is a 0. */
const REQUIRED_COUNTERS = ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "totalPromptTokens"] as const;
/** Counters a provider may leave out: an invalid one is absent, as if not reported (Neon T10). */
const OPTIONAL_COUNTERS = ["cacheWrite5mTokens", "cacheWrite1hTokens", "toolUsePromptTokens", "effectivePromptTokens"] as const;

/**
 * The usage with every token counter a finite count, zero or more. An invalid optional counter is
 * removed, not set to 0: a TTL bucket read as 0 would make the other bucket the inferred remainder
 * and bill every write at the opposite lifetime (Neon T10).
 */
function nonNegativeUsage(usage: TokenUsage): TokenUsage {
  // NaN and infinities are no counts either (Neon S14): `v < 0` is false for both.
  const bad = (v: unknown): boolean => typeof v === "number" && (!Number.isFinite(v) || v < 0);
  if (![...REQUIRED_COUNTERS, ...OPTIONAL_COUNTERS].some((k) => bad(usage[k]))) return usage;
  const out: TokenUsage = { ...usage };
  for (const k of REQUIRED_COUNTERS) if (bad(out[k])) out[k] = 0;
  for (const k of OPTIONAL_COUNTERS) if (bad(out[k])) delete out[k];
  return out;
}

export function estimateCost(
  model: string,
  usage: TokenUsage,
  expectedCacheableTokens = 0,
  options?: { provider?: ProviderKind; ttl1h?: boolean; atMs?: number }
): CostEstimate {
  // A count below zero is no count: nothing is priced from it (eighth review, R14).
  usage = nonNegativeUsage(usage);
  const reportedPrompt =
    usage.totalPromptTokens > 0
      ? usage.totalPromptTokens
      : usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const atMs = options?.atMs;
  const uncertainReasons: CostUncertaintyReason[] = [];

  // Reconcile the cache-write split first: the billed prompt (and so the prompt-length tier) is
  // what the provider charges for, which can exceed the reported aggregate.
  const familyRates = lookupModelPricingInfo(model, options?.provider, { promptTokens: 0, atMs }).rates;
  const { write5mTokens, write1hTokens, reasons: splitReasons } = reconcileCacheWriteSplit(
    usage,
    Boolean(options?.ttl1h && familyRates.cacheWrite1hPer1M !== undefined)
  );
  uncertainReasons.push(...splitReasons);
  // Same size as effectivePromptTokens(), which the hit rates use (input + reads + the reconciled writes).
  const totalPrompt = Math.max(
    reportedPrompt,
    usage.inputTokens + usage.cacheReadTokens + write5mTokens + write1hTokens,
    effectivePromptTokens({ ...usage, effectivePromptTokens: undefined })
  );

  const pricing = lookupModelPricingInfo(model, options?.provider, { promptTokens: totalPrompt, atMs });
  if (totalPrompt !== reportedPrompt && pricing.known) {
    const reportedTier = lookupModelPricingInfo(model, options?.provider, { promptTokens: reportedPrompt, atMs }).tier;
    if (reportedTier !== pricing.tier) uncertainReasons.push("CONTEXT_TIER_INDETERMINATE");
  }
  const { rates, known: pricingKnown } = pricing;
  if (pricingKnown && usage.cacheWriteImplied && rates.cacheWritePer1M > rates.inputPer1M) {
    uncertainReasons.push("CACHE_WRITE_UNREPORTED");
  }

  const cacheHitRate = totalPrompt > 0 ? Math.min(1, Math.max(0, usage.cacheReadTokens / totalPrompt)) : 0;

  const write1hRate = rates.cacheWrite1hPer1M ?? rates.cacheWritePer1M;
  const toolUseTokens = Math.max(0, usage.toolUsePromptTokens ?? 0);
  const inputCostUsd = ((usage.inputTokens + toolUseTokens) * rates.inputPer1M) / 1_000_000;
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
    pricingFamily: pricing.family,
    pricingTier: pricing.tier,
    pricingAsOf: pricing.asOf,
    uncertain: uncertainReasons.length > 0,
    uncertainReasons,
    billedPromptTokens: totalPrompt,
    billedCacheWrite5mTokens: write5mTokens,
    billedCacheWrite1hTokens: write1hTokens,
    inputCostUsd: Number.isFinite(inputCostUsd) ? inputCostUsd : 0,
    cacheReadCostUsd: Number.isFinite(cacheReadCostUsd) ? cacheReadCostUsd : 0,
    cacheWriteCostUsd: Number.isFinite(cacheWriteCostUsd) ? cacheWriteCostUsd : 0,
    outputCostUsd: Number.isFinite(outputCostUsd) ? outputCostUsd : 0,
  };
}
