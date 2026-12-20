import { describe, it, expect, afterEach } from "vitest";
import { KvStore } from "../src/store.js";
import { seedDemoSession } from "../src/demo/fixture.js";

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
    // The second message is the next task: new content, not the compaction's re-cache.
    const c = turn17.diagnosis.compaction!;
    expect(c.newContentTokens).toBeGreaterThan(0);
    expect(c.rewrittenTokens + (c.newContentTokens ?? 0)).toBe(4_800);
    // claude-sonnet-4-5: 4,640 written at $3.75/M and 160 uncached at $3/M, over the $0.30/M cache read,
    // scaled to the summary's estimated share (a counterfactual).
    expect(c.recacheUsd).toBeCloseTo(((4_640 * 3.45 + 160 * 2.7) / 1_000_000) * (c.rewrittenTokens / 4_800), 10);

    const summary = store.getSessionSummary(sessionId)!;
    expect(summary.compactionCount).toBe(1);
    expect(summary.breakCount).toBe(1); // Turn 14's tool reorder is still the only break.
  });
});
