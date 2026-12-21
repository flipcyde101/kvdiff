import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { detectCompaction } from "../src/diff/compaction.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { MAX_JSON_DEPTH, byteOffsetToJsonPath, nestsDeeperThan } from "../src/diff/jsonpath.js";
import { findSectionBreak } from "../src/diff/sections.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { CacheDiagnosis, ProviderKind, TokenUsage, TurnRecord } from "../src/types.js";

/**
 * Seventh review, N22: V8 parses JSON of any depth, but walking the parsed value recursively
 * (stripIgnored, canonical, firstStructuralDiff, JSON.stringify itself) overflows the stack at a
 * few thousand levels. A valid, deeply nested request then failed to fingerprint (HTTP 500 under
 * --heal-timestamps), failed to record, and a stored one made the database fail to reopen. A body
 * nested deeper than MAX_JSON_DEPTH is now handled like a body that is not JSON: compared byte by
 * byte, never walked.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const nested = (depth: number, leaf = "1") => "[".repeat(depth) + leaf + "]".repeat(depth);
/** A Messages request whose first message nests `depth` arrays (the content sits two levels down already). */
const anthropicBody = (depth: number, leaf = "1", extra = "") =>
  `{"model":"claude-sonnet-4-5","system":"s","messages":[{"role":"user","content":${nested(depth, leaf)}}${extra}]}`;
const buf = (s: string) => Buffer.from(s, "utf8");
const DEPTHS = [3_000, 100_000];
const usage: TokenUsage = { inputTokens: 5_000, cacheReadTokens: 0, cacheWriteTokens: 10, outputTokens: 5, totalPromptTokens: 5_010 };

describe("N22: nestsDeeperThan", () => {
  const parse = (text: string) => JSON.parse(text) as unknown;

  it("counts arrays and objects, and stops at the bound", () => {
    expect(nestsDeeperThan(parse(nested(MAX_JSON_DEPTH)))).toBe(false);
    expect(nestsDeeperThan(parse(nested(MAX_JSON_DEPTH + 1)))).toBe(true);
    expect(nestsDeeperThan(parse('{"a":'.repeat(MAX_JSON_DEPTH + 1) + "1" + "}".repeat(MAX_JSON_DEPTH + 1)))).toBe(true);
    expect(nestsDeeperThan(parse('{"a":[{"b":[1,2,{"c":null}]}]}'), 5)).toBe(false);
    expect(nestsDeeperThan(parse('{"a":[{"b":[1,2,{"c":null}]}]}'), 4)).toBe(true);
    for (const scalar of [null, 1, "[[[[", true, undefined]) expect(nestsDeeperThan(scalar, 0)).toBe(false);
    expect(nestsDeeperThan([], 0)).toBe(true);
  });

  it("depth is the nesting, not the number of values", () => {
    expect(nestsDeeperThan(parse("[" + "[1],".repeat(5_000) + "[1]]"), 2)).toBe(false);
    expect(nestsDeeperThan(parse("[" + "[1],".repeat(5_000) + "[[1]]]"), 2)).toBe(true);
  });

  it("is itself safe at any depth", () => {
    expect(nestsDeeperThan(parse(nested(500_000)))).toBe(true);
    expect(nestsDeeperThan(parse(nested(500_000)), 1_000_000)).toBe(false);
  });
});

describe("N22: byteOffsetToJsonPath", () => {
  it("names every level of a path within the bound and cuts a deeper one", () => {
    const within = buf(nested(MAX_JSON_DEPTH));
    expect(byteOffsetToJsonPath(within, MAX_JSON_DEPTH)).toBe("$" + "[0]".repeat(MAX_JSON_DEPTH));
    const beyond = buf(nested(50_000));
    expect(byteOffsetToJsonPath(beyond, 50_000)).toBe("$" + "[0]".repeat(MAX_JSON_DEPTH) + "…");
  });
});

describe("N22: a deeply nested request is fingerprinted like a body that is not JSON", () => {
  for (const provider of ["anthropic", "openai", "gemini", "local-openai"] as ProviderKind[]) {
    for (const depth of DEPTHS) {
      it(`${provider}, ${depth.toLocaleString("en-US")} levels`, () => {
        const raw = buf(anthropicBody(depth));
        const fp = extractConversationFingerprint(provider, raw);
        // Exactly what a body that could not be parsed gets.
        expect(fp).toEqual(extractConversationFingerprint(provider, raw, null));
        expect(fp.explicitKey).toBeNull();
        expect(fp.systemHash).toBeNull();
        expect(fp.messageCount).toBe(1);
        expect(fp.history).toBeUndefined();
        expect(fp.firstUserHash).toMatch(/^[0-9a-f]{16}$/);
        // Also when the caller hands over the parsed body.
        expect(extractConversationFingerprint(provider, raw, JSON.parse(raw.toString("utf8")) as Record<string, unknown>)).toEqual(fp);
      });
    }
  }

  it("a body within the bound is still read in full", () => {
    const fp = extractConversationFingerprint("anthropic", buf(anthropicBody(200, "1", ',{"role":"assistant","content":"ok"}')));
    expect(fp.messageCount).toBe(2);
    expect(fp.systemHash).not.toBeNull();
    expect(fp.history).toMatchObject({ kind: "messages" });
  });
});

describe("N22: a deeply nested request is diagnosed byte by byte", () => {
  const prevTurn = (body: string): TurnRecord => ({
    id: 1, sessionId: "s", turnIndex: 1, timestampMs: 1_700_000_000_000, provider: "anthropic", endpoint: "/v1/messages", model: "claude-sonnet-4-5",
    statusCode: 200, latencyMs: 10, healed: false, healChanges: [], usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 5_000, outputTokens: 5, totalPromptTokens: 5_010 },
    costUsd: 0, diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
    rawRequestBody: body,
  });
  const diagnose = (prev: string, curr: string, parsed?: Record<string, unknown>) =>
    diagnoseCacheBreak({
      provider: "anthropic", prevTurn: prevTurn(prev), currBody: buf(curr), currModel: "claude-sonnet-4-5", currTimestampMs: 1_700_000_010_000,
      currUsage: usage, ...(parsed ? { currObj: parsed } : {}),
    });

  for (const depth of DEPTHS) {
    it(`both bodies ${depth.toLocaleString("en-US")} levels deep: the first differing byte is found`, () => {
      const prev = anthropicBody(depth, "1");
      const curr = anthropicBody(depth, "2");
      const d = diagnose(prev, curr);
      expect(d.byteOffset).toBe(prev.indexOf("1]"));
      expect(d.kind).not.toBe("NONE");
      // The location is shown, so its path is cut at the bound instead of naming every level.
      expect(d.jsonPath).toBe("$.messages[0].content" + "[0]".repeat(MAX_JSON_DEPTH - 3) + "…");
      // The same with the caller's parsed body.
      expect(diagnose(prev, curr, JSON.parse(curr) as Record<string, unknown>).byteOffset).toBe(d.byteOffset);
    });

    it(`only one body ${depth.toLocaleString("en-US")} levels deep`, () => {
      const shallow = anthropicBody(3, "1");
      expect(() => diagnose(shallow, anthropicBody(depth, "1"))).not.toThrow();
      expect(() => diagnose(anthropicBody(depth, "1"), shallow)).not.toThrow();
    });

    it(`findSectionBreak and detectCompaction leave ${depth.toLocaleString("en-US")} levels alone`, () => {
      const prev = anthropicBody(depth, "1", ',{"role":"assistant","content":"a"},{"role":"user","content":"b"},{"role":"assistant","content":"c"}');
      const curr = anthropicBody(depth, "2");
      expect(findSectionBreak("anthropic", buf(prev), buf(curr))).toBeNull();
      const parsed = (text: string) => JSON.parse(text) as Record<string, unknown>;
      expect(findSectionBreak("anthropic", buf(prev), buf(curr), parsed(prev), parsed(curr))).toBeNull();
      expect(detectCompaction("anthropic", parsed(prev), parsed(curr))).toBeNull();
    });
  }
});

describe("N22: a stored deeply nested request does not break the database", () => {
  it("is recorded, compared with its parent, and the database reopens after a fingerprint recompute", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-r7-deep-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "kv.db");
    const store = new KvStore(path);
    store.createSession({ id: "s", label: "s", healed: false });
    let at = 1_767_500_000_000;
    const record = (body: string): TurnRecord => {
      const raw = buf(body);
      at += 15_000;
      const started = at;
      const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
        diagnoseCacheBreak({ provider: "anthropic", prevTurn: prev, currBody: raw, currModel: "claude-sonnet-4-5", currTimestampMs: started + 100, currRequestStartMs: started, currUsage: usage });
      return store.recordTurnAtomic(
        "s", "anthropic", extractConversationFingerprint("anthropic", raw),
        (prev, turnIndex): NewTurn => ({
          sessionId: "s", turnIndex, timestampMs: started + 100, requestStartedMs: started, provider: "anthropic", endpoint: "/v1/messages",
          model: "claude-sonnet-4-5", statusCode: 200, latencyMs: 100, healed: false, healChanges: [], usage,
          diagnosis: diagnose(prev), rawRequestBody: body,
        }),
        { requestStartedMs: started, diagnose }
      );
    };
    const t1 = record(anthropicBody(3_000, "1"));
    const t2 = record(anthropicBody(3_000, "1", ',{"role":"assistant","content":"ok"},{"role":"user","content":"more"}'));
    expect(t1.diagnosis.kind).toBe("FIRST_TURN");
    // The same first 128 bytes: the second request is compared with the first.
    expect(t2.diagnosis.prevTurnIndex).toBe(t1.turnIndex);
    store.close();

    const db = new DatabaseSync(path);
    db.exec("UPDATE turns SET fp_version = NULL");
    db.close();
    const reopened = new KvStore(path);
    cleanups.push(() => reopened.close());
    expect(reopened.getSessionTurns("s")).toHaveLength(2);
    const check = new DatabaseSync(path);
    const pending = check.prepare("SELECT COUNT(*) AS n FROM turns WHERE fp_version IS NULL").get() as { n: number };
    check.close();
    expect(pending.n).toBe(0);
  });
});
