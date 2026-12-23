import { describe, expect, it } from "vitest";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { detectCompaction } from "../src/diff/compaction.js";
import type { TokenUsage, TurnRecord } from "../src/types.js";
import { body, claude, history, summary, usage } from "./helpers/recorded-compaction.js";

/**
 * Astra R04 (ninth round): the kept part's token bound and the new items' byte bound are both upper
 * bounds. When together they cannot hold the prompt the provider measured, one of the sizing
 * assumptions failed, so cache reads that reach the kept bound prove nothing: the compaction is not
 * confirmed (service unknown, loss unmeasured). Checked before any service conclusion.
 */

function prev(b: unknown, u: TokenUsage): TurnRecord {
  return {
    id: 1, sessionId: "s", turnIndex: 3, timestampMs: 1_700_000_000_000, requestStartedMs: 1_700_000_000_000 - 300,
    provider: "anthropic", endpoint: "/v1/messages", model: claude, statusCode: 200, latencyMs: 300, healed: false, healChanges: [],
    usage: u, costUsd: 0.1,
    diagnosis: { kind: "NONE", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "ok", wastedUsd: 0, cacheHitRate: 0.9 },
    rawRequestBody: JSON.stringify(b),
    baselineRelation: "predecessor",
  };
}
const diagnose = (p: TurnRecord, curr: unknown, u: TokenUsage) =>
  diagnoseCacheBreak({
    provider: "anthropic", prevTurn: p, currBody: Buffer.from(JSON.stringify(curr), "utf8"), currModel: claude,
    currTimestampMs: p.timestampMs + 20_000, currRequestStartMs: p.timestampMs + 19_000, currUsage: u,
  });

describe("R04: bounds that cannot hold the measured prompt confirm nothing", () => {
  const p = prev(body(history(16)), usage(50_000, 60_000));
  const curr = body([summary]);
  const shape = detectCompaction("anthropic", JSON.parse(p.rawRequestBody), curr)!;
  const kept = shape.keptTokenBound!;
  const fits = kept + shape.newItemBytes;

  it("the fixture: a small, known kept bound and a plain-text summary", () => {
    expect(shape.gaps).toEqual([]);
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(5_000);
    expect(shape.opaqueNewContent).toBe(false);
  });

  it("reads that reach the kept bound do not confirm a prompt the two bounds cannot hold (the reviewer's case)", () => {
    const d = diagnose(p, curr, usage(kept, fits + 1));
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.compaction).toMatchObject({ confidence: "possible", prefixService: "unknown", recacheUsd: null });
    expect(d.wastedUsd).toBeNull();
    expect(d.summary).toMatch(/the request's sizes do not explain the counts/);
    // Reading more than the kept bound changes nothing: the prompt is still unexplained.
    expect(diagnose(p, curr, usage(kept + 500, fits + 1_000)).kind).not.toBe("COMPACTED");
  });

  it("a prompt the bounds can hold is confirmed, up to exactly their sum", () => {
    for (const total of [kept + 20, fits]) {
      const d = diagnose(p, curr, usage(kept, total));
      expect(d.kind).toBe("COMPACTED");
      expect(d.compaction).toMatchObject({ confidence: "confirmed", prefixService: "served" });
    }
  });

  it("new items whose bytes bound nothing (an image by URL) leave the check out", () => {
    const image = { role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.com/screens/checkout.png" } }] };
    const withImage = body([summary, image]);
    const s = detectCompaction("anthropic", JSON.parse(p.rawRequestBody), withImage)!;
    expect(s.opaqueNewContent).toBe(true);
    const d = diagnose(p, withImage, usage(s.keptTokenBound!, s.keptTokenBound! + s.newItemBytes + 5_000));
    expect(d.kind).toBe("COMPACTED");
  });

  it("a baseline prompt smaller than the kept bytes is the kept bound in the check too", () => {
    const base = kept - 200;
    const small = prev(body(history(16)), usage(base - 100, base));
    expect(diagnose(small, curr, usage(base, base + shape.newItemBytes)).kind).toBe("COMPACTED");
    expect(diagnose(small, curr, usage(base, base + shape.newItemBytes + 1)).kind).not.toBe("COMPACTED");
  });
});
