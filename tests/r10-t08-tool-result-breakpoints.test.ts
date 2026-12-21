import { describe, expect, it } from "vitest";
import { cacheTtlMs, cacheTtlPolicy } from "../src/diff/diagnose.js";

/**
 * Neon T08: a breakpoint inside a tool_result's content blocks is one of the positions the Messages
 * API defines (anthropic-forms and the healer already honor it). The cache lifetime and the TTL
 * policy read it too, so a 1h breakpoint there prices writes at the 1h rate and keeps TTL expiry
 * detection.
 */

const result = (cc: Record<string, unknown>) => ({
  model: "claude-sonnet-4-5",
  messages: [
    { role: "user", content: "Run it." },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "output", cache_control: cc }] }] },
  ],
});

describe("T08: tool_result content breakpoints", () => {
  it("a 1h breakpoint there sets the 1h lifetime", () => {
    expect(cacheTtlMs("anthropic", result({ type: "ephemeral", ttl: "1h" }))).toBe(60 * 60_000);
    expect(cacheTtlPolicy("anthropic", result({ type: "ephemeral", ttl: "1h" }))).toEqual({ minMs: 60 * 60_000, maxMs: 60 * 60_000 });
  });

  it("a 5m breakpoint there is a breakpoint: the request writes a cache", () => {
    expect(cacheTtlPolicy("anthropic", result({ type: "ephemeral" }))).toEqual({ minMs: 5 * 60_000, maxMs: 5 * 60_000 });
  });

  it("control: a key named cache_control inside tool input is not a breakpoint", () => {
    const body = { model: "claude-sonnet-4-5", messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "x", input: { cache_control: { type: "ephemeral", ttl: "1h" } } }] }] };
    expect(cacheTtlMs("anthropic", body)).toBe(5 * 60_000);
    expect(cacheTtlPolicy("anthropic", body)).toBeNull();
  });
});
