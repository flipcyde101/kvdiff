import type { ProviderKind } from "../types.js";
import { isGeminiGenerationPath } from "./gemini.js";

export function detectProvider(
  urlPath: string,
  headers: Record<string, string | string[] | undefined>,
  isLocalUpstream: boolean,
  /** The HTTP method, when known: only a POST is a Gemini generation (eighth review, R01). */
  method?: string
): ProviderKind {
  const cleanPath = urlPath.split("?")[0] || "/";

  if (cleanPath.startsWith("/v1/messages") || headers["anthropic-version"] !== undefined) {
    return "anthropic";
  }

  // The path decides on its own: Vertex AI and Gemini OAuth requests carry a Bearer token, not an
  // x-goog-api-key header (N14).
  const generationMethod = method === undefined || method.toUpperCase() === "POST";
  if ((generationMethod && isGeminiGenerationPath(cleanPath)) || headers["x-goog-api-key"] !== undefined) {
    return "gemini";
  }

  if (isLocalUpstream) {
    return "local-openai";
  }

  return "openai";
}
