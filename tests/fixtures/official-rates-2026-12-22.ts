/**
 * Independently transcribed list prices (USD per 1M tokens) used to check src/pricing.ts.
 *
 * Read on 2026-12-22 from the providers' official pricing pages:
 *   Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
 *   OpenAI:    https://developers.openai.com/api/docs/pricing  (Standard tier)
 *   Google:    https://ai.google.dev/gemini-api/docs/pricing  (redirects to https://aistudio.google.com/docs/pricing; Standard paid tier, text input)
 *
 * Keep this file separate from the implementation: a test that reads its expected values
 * from the code under test proves nothing.
 */

export const FIXTURE_AS_OF = "2026-12-22";

export interface FixtureRates {
  input: number;
  cachedInput: number;
  /** Anthropic 5-minute write; OpenAI 30-minute write where listed; otherwise the input price. */
  cacheWrite: number;
  /** Anthropic 1-hour write (only Anthropic lists one). */
  cacheWrite1h?: number;
  output: number;
}

export interface FixtureModel {
  model: string;
  standard: FixtureRates;
  /** Rates for prompts above `longAbove` tokens, when the page lists a prompt-length tier. */
  long?: FixtureRates;
  longAbove?: number;
}

const a = (input: number, w5: number, w1: number, read: number, output: number): FixtureRates => ({
  input,
  cachedInput: read,
  cacheWrite: w5,
  cacheWrite1h: w1,
  output,
});

const o = (input: number, cachedInput: number, output: number, write?: number): FixtureRates => ({
  input,
  cachedInput,
  cacheWrite: write ?? input,
  output,
});

export const ANTHROPIC_FIXTURE: FixtureModel[] = [
  { model: "claude-fable-5-2", standard: a(8, 10, 16, 0.2, 40) },
  { model: "claude-mythos-5-2", standard: a(8, 10, 16, 0.2, 40) },
  { model: "claude-fable-5-1", standard: a(10, 12.5, 20, 0.25, 50) },
  { model: "claude-fable-5", standard: a(10, 12.5, 20, 1, 50) },
  { model: "claude-opus-5-6", standard: a(4, 5, 8, 0.2, 20) },
  { model: "claude-opus-5-5", standard: a(4, 5, 8, 0.2, 20) },
  { model: "claude-opus-5", standard: a(5, 6.25, 10, 0.5, 25) },
  { model: "claude-opus-4-8", standard: a(5, 6.25, 10, 0.5, 25) },
  { model: "claude-opus-4-7", standard: a(5, 6.25, 10, 0.5, 25) },
  { model: "claude-opus-4-6", standard: a(5, 6.25, 10, 0.5, 25) },
  { model: "claude-opus-4-5", standard: a(5, 6.25, 10, 0.5, 25) },
  { model: "claude-opus-4-5-20251101", standard: a(5, 6.25, 10, 0.5, 25) },
  { model: "claude-opus-4-1-20250805", standard: a(15, 18.75, 30, 1.5, 75) },
  { model: "claude-opus-4-20250514", standard: a(15, 18.75, 30, 1.5, 75) },
  { model: "claude-sonnet-5-6", standard: a(2, 2.5, 4, 0.1, 10) },
  { model: "claude-sonnet-5-5", standard: a(2, 2.5, 4, 0.1, 10) },
  { model: "claude-sonnet-5", standard: a(2, 2.5, 4, 0.2, 10) },
  { model: "claude-sonnet-4-6", standard: a(3, 3.75, 6, 0.3, 15) },
  { model: "claude-sonnet-4-5", standard: a(3, 3.75, 6, 0.3, 15) },
  { model: "claude-sonnet-4-5-20250929", standard: a(3, 3.75, 6, 0.3, 15) },
  { model: "claude-sonnet-4-20250514", standard: a(3, 3.75, 6, 0.3, 15) },
  {
    model: "claude-haiku-5-5",
    standard: a(0.1, 0.125, 0.2, 0.01, 0.5),
    long: a(0.5, 0.625, 1, 0.05, 2.5),
    longAbove: 100_000,
  },
  { model: "claude-haiku-4-5", standard: a(1, 1.25, 2, 0.1, 5) },
  { model: "claude-haiku-4-5-20251001", standard: a(1, 1.25, 2, 0.1, 5) },
];

export const OPENAI_FIXTURE: FixtureModel[] = [
  { model: "gpt-6.3-astra", standard: o(8, 0.4, 40, 10), long: o(16, 0.8, 60, 20), longAbove: 272_000 },
  { model: "gpt-6.2-astra", standard: o(8, 0.4, 40, 10), long: o(16, 0.8, 60, 20), longAbove: 272_000 },
  { model: "gpt-6-astra", standard: o(10, 1, 50, 12.5), long: o(20, 2, 75, 25), longAbove: 272_000 },
  { model: "gpt-6.2-sol", standard: o(2, 0.1, 10, 2.5), long: o(4, 0.2, 15, 5), longAbove: 272_000 },
  { model: "gpt-6.1-sol", standard: o(2, 0.1, 10, 2.5), long: o(4, 0.2, 15, 5), longAbove: 272_000 },
  { model: "gpt-6-sol", standard: o(2, 0.2, 10, 2.5), long: o(4, 0.4, 15, 5), longAbove: 272_000 },
  { model: "gpt-6.1-terra", standard: o(1, 0.05, 5, 1.25), long: o(2, 0.1, 7.5, 2.5), longAbove: 272_000 },
  { model: "gpt-6-luna", standard: o(0.1, 0.01, 0.5, 0.125), long: o(0.2, 0.02, 0.75, 0.25), longAbove: 272_000 },
  { model: "gpt-5.6-sol", standard: o(5, 0.5, 30, 6.25), long: o(10, 1, 45, 12.5), longAbove: 272_000 },
  { model: "gpt-5.6-terra", standard: o(2, 0.2, 12, 2.5), long: o(4, 0.4, 18, 5), longAbove: 272_000 },
  { model: "gpt-5.6-luna", standard: o(0.2, 0.02, 1.2, 0.25), long: o(0.4, 0.04, 1.8, 0.5), longAbove: 272_000 },
  { model: "gpt-5.5", standard: o(5, 0.5, 30), long: o(10, 1, 45), longAbove: 272_000 },
  { model: "gpt-5.4", standard: o(2.5, 0.25, 15), long: o(5, 0.5, 22.5), longAbove: 272_000 },
  { model: "gpt-5.4-mini", standard: o(0.75, 0.075, 4.5) },
  { model: "gpt-5.4-nano", standard: o(0.2, 0.02, 1.25) },
  { model: "gpt-5.3-codex", standard: o(1.75, 0.175, 14) },
  { model: "gpt-5.2", standard: o(1.75, 0.175, 14) },
  { model: "gpt-5.1", standard: o(1.25, 0.125, 10) },
  { model: "gpt-4.1", standard: o(2, 0.5, 8) },
  { model: "gpt-4.1-2025-04-14", standard: o(2, 0.5, 8) },
  { model: "gpt-4.1-mini", standard: o(0.4, 0.1, 1.6) },
  { model: "gpt-4o", standard: o(2.5, 1.25, 10) },
  { model: "gpt-4o-2024-08-06", standard: o(2.5, 1.25, 10) },
  { model: "gpt-4o-mini", standard: o(0.15, 0.075, 0.6) },
  { model: "gpt-4o-mini-2024-07-18", standard: o(0.15, 0.075, 0.6) },
];

export const GEMINI_FIXTURE: FixtureModel[] = [
  { model: "gemini-4-carbon", standard: o(4, 0.2, 20) },
  { model: "gemini-4-neon", standard: o(3, 0.15, 15) },
  { model: "gemini-helium", standard: o(1.5, 0.075, 7.5) },
  { model: "gemini-4-hydrogen", standard: o(1.5, 0.075, 7.5) },
  { model: "gemini-3.5-flash-lite", standard: o(0.3, 0.03, 2.5) },
  { model: "gemini-3.1-pro-preview", standard: o(2, 0.2, 12), long: o(4, 0.4, 18), longAbove: 200_000 },
  { model: "gemini-3.1-pro-preview-customtools", standard: o(2, 0.2, 12), long: o(4, 0.4, 18), longAbove: 200_000 },
  { model: "gemini-3.1-flash-lite", standard: o(0.25, 0.025, 1.5) },
  { model: "gemini-3-flash-preview", standard: o(0.5, 0.05, 3) },
  { model: "gemini-2.5-flash-lite", standard: o(0.1, 0.01, 0.4) },
  { model: "models/gemini-4-neon", standard: o(3, 0.15, 15) },
];

/** Gemini 3.8 / 3.6 Flash change price on 2027-01-01 (page: "through December 31, 2026" / "starting January 1, 2027"). */
export const GEMINI_SCHEDULED_FIXTURE = {
  models: ["gemini-3.8-flash", "gemini-3.6-flash"],
  before: o(0.75, 0.075, 3.75),
  after: o(1.5, 0.15, 7.5),
  effectiveFrom: "2027-01-01T00:00:00Z",
};

/**
 * Names that must NOT get a price: not on any official page on 2026-12-22, retired, priced by a
 * third party (Bedrock, Vertex), or an unrecognized variant of a known family.
 */
export const MUST_BE_UNKNOWN: Array<{ model: string; provider?: "anthropic" | "openai" | "gemini" }> = [
  { model: "gpt-5-unknown" },
  { model: "gpt-5" },
  { model: "gpt-5-mini" },
  { model: "gpt-5-nano" },
  { model: "gpt-5-codex" },
  { model: "gpt-5.1-codex" },
  { model: "gpt-5.1-codex-mini" },
  { model: "o3" },
  { model: "o4-mini" },
  { model: "gpt-6.2-sol-turbo" },
  { model: "gpt-4o-9999-99-99" },
  { model: "claude-sonnet-4-5-20251399" },
  { model: "claude-sonnet-4-5", provider: "openai" },
  { model: "gpt-4o-audio-preview" },
  { model: "openai/gpt-4o" },
  { model: "gemini-2.5-pro" },
  { model: "gemini-2.5-flash" },
  { model: "gemini-2.0-flash" },
  { model: "gemini-4-argon" },
  { model: "claude-3-haiku-20240307" },
  { model: "claude-3-5-haiku-20241022" },
  { model: "claude-3-7-sonnet-20250219" },
  { model: "claude-3-opus-20240229" },
  { model: "claude-sonnet-4-5-foo" },
  { model: "claude-opus-4-6-20260101" },
  { model: "claude-opus-4-1" },
  { model: "anthropic.claude-opus-5-5" },
  { model: "anthropic.claude-opus-5-6" },
  { model: "global.anthropic.claude-fable-5-2" },
  { model: "claude-haiku-4-5@20251001" },
  { model: "deepseek-chat", provider: "openai" },
  { model: "mistral-large-latest", provider: "openai" },
  { model: "" },
];
