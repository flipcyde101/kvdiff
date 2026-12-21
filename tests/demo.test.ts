import { describe, it, expect, afterEach } from "vitest";
import { KvStore } from "../src/store.js";
import { seedDemoSession } from "../src/demo/fixture.js";
import { detectCompaction } from "../src/diff/compaction.js";

describe("seedDemoSession (--demo fixture)", () => {
  let store: KvStore | null = null;

  afterEach(() => {
    store?.close();
    store = null;
  });

  it("runs the real diagnosis engine across a 17-turn session with Turn 14 MCP cache bust and Turn 15 --heal recovery", () => {
    store = new KvStore(":memory:");
    const sessionId = seedDemoSession(store);
    const turns = store.getSessionTurns(sessionId);

    expect(turns.length).toBeGreaterThanOrEqual(16);
    // Turn 14 is the showcase MCP tool-reorder cache bust
    const turn14 = turns[13];
    expect(turn14.turnIndex).toBe(14);
    expect(turn14.diagnosis.kind).toBe("TOOL_REORDER");
    expect(turn14.diagnosis.jsonPath).toBe("$.tools[9].name");
    expect(turn14.diagnosis.byteOffset).toBe(1670);
    expect(turn14.diagnosis.wastedUsd).toBeGreaterThan(0.2);

    // Turn 15 shows --heal snapping cache hit back above 90% with exact Turn 13 tool prefix restored
    const turn13 = turns[12];
    const turn15 = turns[14];
    expect(turn15.healed).toBe(true);
    expect(turn15.healChanges).toEqual(["reordered 15 tool definitions by name"]);
    expect(turn15.diagnosis.cacheHitRate).toBeGreaterThan(0.9);
    expect(turn15.diagnosis.kind).toBe("NONE");
    expect(turn15.diagnosis.jsonPath).toBe("$.tools[9].name");
    expect(turn15.diagnosis.jsonPath).not.toBe("$.tools[0].description");
    expect(turn15.diagnosis.byteOffset).toBe(1670);

    // Tools prefix on Turn 15 matches Turn 13 byte-for-byte, and Turn 16 appends cleanly at $.messages[15]
    const turn13Tools = JSON.stringify(JSON.parse(turn13.rawRequestBody).tools);
    const turn15Tools = JSON.stringify(JSON.parse(turn15.rawRequestBody).tools);
    expect(turn15Tools).toBe(turn13Tools);

    const turn16 = turns[15];
    expect(turn16.diagnosis.kind).toBe("NONE");
    expect(turn16.diagnosis.jsonPath).toBe("$.messages[15]");
  });

  it("keeps the figures the demo is shown with: turn 17 COMPACTED and $0.3767 lost to misses", () => {
    store = new KvStore(":memory:");
    const sessionId = seedDemoSession(store);
    const turn17 = store.getSessionTurns(sessionId)[16];
    expect(turn17.diagnosis.kind).toBe("COMPACTED");
    const s = store.getSessionSummary(sessionId)!;
    expect(s.knownWastedUsd!.toFixed(4)).toBe("0.3767");
    expect(s.totalWastedUsd!.toFixed(4)).toBe("0.3767");
    expect(s.compactionCount).toBe(1);
  });

  it("turn 17's request is as large as its usage: the sizes hold the measured prompt (Astra R04)", () => {
    store = new KvStore(":memory:");
    const turns = store.getSessionTurns(seedDemoSession(store));
    const shape = detectCompaction("anthropic", JSON.parse(turns[15].rawRequestBody), JSON.parse(turns[16].rawRequestBody))!;
    const usage = turns[16].usage;
    // The reads reach the kept part's bound, and the kept part and the new messages can hold the prompt.
    expect(shape.keptTokenBound).not.toBeNull();
    expect(usage.cacheReadTokens).toBeGreaterThanOrEqual(shape.keptTokenBound!);
    expect(shape.opaqueNewContent).toBe(false);
    expect(shape.keptTokenBound! + shape.newItemBytes).toBeGreaterThanOrEqual(usage.totalPromptTokens);
  });

  it("ends with a Claude Code /compact turn: tools and system still cached, history re-cached once", () => {
    store = new KvStore(":memory:");
    const sessionId = seedDemoSession(store);
    const turns = store.getSessionTurns(sessionId);
    expect(turns).toHaveLength(17);

    const turn17 = turns[16];
    expect(turn17.healed).toBe(false);
    expect(turn17.diagnosis.kind).toBe("COMPACTED");
    expect(turn17.diagnosis.prevTurnIndex).toBe(16);
    expect(turn17.diagnosis.jsonPath).toMatch(/^\$\.messages\[0\]/);
    // The fixture prices a prompt as 78,000 prefix tokens (tools + system) plus 2,400 per message.
    expect(turn17.usage.totalPromptTokens).toBe(78_000 + 2 * 2_400);
    expect(turn17.diagnosis.compaction).toMatchObject({
      messagesBefore: 16,
      messagesAfter: 2,
      replacedMessages: 16,
      keptPrefixTokens: 78_000,
      uncachedTokens: 4_800,
      confidence: "confirmed",
      expected: true,
    });
    // Tools and system prompt were fully served, so every uncached token is the one-time re-cache.
    const c = turn17.diagnosis.compaction!;
    expect(c.rewrittenTokens).toBe(4_800);
    expect(c.newContentTokens).toBeUndefined();
    // claude-sonnet-4-5: 4,640 written at $3.75/M and 160 uncached at $3/M, over the $0.30/M cache read (a counterfactual).
    expect(c.recacheUsd).toBeCloseTo((4_640 * 3.45 + 160 * 2.7) / 1_000_000, 10);

    const summary = store.getSessionSummary(sessionId)!;
    expect(summary.compactionCount).toBe(1);
    expect(summary.breakCount).toBe(1); // Turn 14's tool reorder is still the only break.
  });
});
