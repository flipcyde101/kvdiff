import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import { parseAnthropicUsage } from "../src/providers/anthropic.js";
import { evaluateCiGates } from "../src/cli.js";
import type { CacheDiagnosis, TurnRecord } from "../src/types.js";

/**
 * Claude Code 2.1.332 in print mode, recorded through kvdiff against a local stand-in for the API:
 * three typed prompts, `/compact`, one more prompt (five Messages requests, the usage the stand-in
 * reported). The fixture keeps the requests' structure as sent (key order, block types,
 * cache_control, the billing line, the typed prompts, the opening of the summary); all other text is
 * synthetic text of the same length, and the device and session are made up.
 *
 * What the client does that kvdiff has to read:
 * - a typed prompt (and the system message in `messages`) is sent as a list with one text part
 *   while it is the newest message, and as plain text in every later request;
 * - system[0] is a billing line, `x-anthropic-billing-header: cc_version=...; cc_entrypoint=...;`,
 *   whose value changes with the first message, so it changed with the compaction.
 */

interface Recorded {
  body: Record<string, unknown>;
  usage: Record<string, unknown>;
}
const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/claude-code-2.1.332/compact-session.json", import.meta.url), "utf8")
) as { requests: Recorded[] };

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

let clock = 1_767_300_000_000;

function replay(requests: Recorded[], path = ":memory:", session = true): { store: KvStore; turns: TurnRecord[] } {
  const store = new KvStore(path);
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      // already closed by the test
    }
  });
  if (session) store.createSession({ id: "s", label: "claude", healed: false });
  const turns: TurnRecord[] = [];
  for (const r of requests) {
    const raw = Buffer.from(JSON.stringify(r.body), "utf8");
    const usage = parseAnthropicUsage({ usage: r.usage });
    const model = String(r.body.model);
    clock += 20_000;
    const at = clock;
    const fp = extractConversationFingerprint("anthropic", raw);
    const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
      diagnoseCacheBreak({ provider: "anthropic", prevTurn: prev, currBody: raw, currModel: model, currTimestampMs: at + 800, currRequestStartMs: at, currUsage: usage });
    turns.push(
      store.recordTurnAtomic(
        "s",
        "anthropic",
        fp,
        (prev, turnIndex): NewTurn => ({
          sessionId: "s", turnIndex, timestampMs: at + 800, requestStartedMs: at, provider: "anthropic", endpoint: "/v1/messages",
          model, statusCode: 200, latencyMs: 800, healed: false, healChanges: [], usage,
          diagnosis: diagnose(prev), rawRequestBody: raw.toString("utf8"),
        }),
        { requestStartedMs: at, diagnose }
      )
    );
  }
  return { store, turns };
}

describe("Claude Code 2.1.332: three prompts, /compact, one more prompt", () => {
  it("the fixture has the forms that broke linking: a prompt as one part, then as plain text, and a billing line that changes", () => {
    const [, second, third, , after] = fixture.requests.map((r) => r.body as { system: Array<{ text: string }>; messages: Array<{ content: unknown }> });
    expect(Array.isArray(second.messages[3].content)).toBe(true);
    expect(typeof third.messages[3].content).toBe("string");
    expect(second.system[0].text).toMatch(/^x-anthropic-billing-header: cc_version=/);
    expect(after.system[0].text).not.toBe(second.system[0].text);
    expect(after.system.slice(1)).toEqual(second.system.slice(1));
  });

  it("links every turn after the first to the one before it", () => {
    const { turns } = replay(fixture.requests);
    expect(turns.map((t) => t.diagnosis.kind)).toEqual(["FIRST_TURN", "NONE", "NONE", "NONE", "NONE"]);
    for (const t of turns.slice(1, 4)) {
      expect(t.diagnosis.prevTurnIndex).toBe(t.turnIndex - 1);
      expect(t.diagnosis.baselineInferred).toBeUndefined();
      expect(t.diagnosis.baselineUnreliable).toBeUndefined();
    }
  });

  it("reports /compact as a possible compaction of the turn before it, with every structural check passed", () => {
    const { turns } = replay(fixture.requests);
    const after = turns[4].diagnosis;
    expect(after.prevTurnIndex).toBe(4);
    expect(after.compaction).toMatchObject({ confidence: "possible", expected: false, evidenceGaps: [], messagesBefore: 8, messagesAfter: 5 });
    // Not confirmed: nothing here proves the kept part was served from cache.
    expect(after.kind).not.toBe("COMPACTED");
  });

  it("fails --fail-on-compaction (exit 2), where it passed before", () => {
    const { store } = replay(fixture.requests);
    const gate = evaluateCiGates(store.getSessionSummary("s"), { failOnBreak: false, failOnCompaction: true }, undefined, store.getSessionTurnSummaries("s"));
    expect(gate.status).toBe("failed");
    expect(gate.reasons.join("\n")).toMatch(/1 reported as a possible compaction: turn 5/);
  });

  it("reads the requests as sent like the same requests in one form and without the billing line", () => {
    const normalised = fixture.requests.map((r) => {
      const body = structuredClone(r.body) as { system: Array<{ text?: string }>; messages: Array<{ content: unknown }> };
      for (const m of body.messages) if (typeof m.content === "string") m.content = [{ type: "text", text: m.content }];
      body.system = body.system.filter((b) => !String(b.text ?? "").startsWith("x-anthropic-billing-header"));
      return { body: body as unknown as Record<string, unknown>, usage: r.usage };
    });
    const read = (turns: TurnRecord[]) =>
      turns.map((t) => {
        const c = t.diagnosis.compaction;
        return {
          kind: t.diagnosis.kind,
          prev: t.diagnosis.prevTurnIndex,
          compaction: c ? { confidence: c.confidence, gaps: c.evidenceGaps, before: c.messagesBefore, after: c.messagesAfter, service: c.prefixService } : null,
        };
      });
    expect(read(replay(fixture.requests).turns)).toEqual(read(replay(normalised).turns));
  });

  it("the stored bodies are the bytes the client sent", () => {
    const { store } = replay(fixture.requests);
    const stored = store.getSessionTurns("s").map((t) => t.rawRequestBody);
    expect(stored).toEqual(fixture.requests.map((r) => JSON.stringify(r.body)));
  });

  it("a database an earlier 0.2 build wrote is recomputed, so the compaction after it links to its turns", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-cc-replay-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "kvdiff.db");
    const first = replay(fixture.requests.slice(0, 4), path);
    first.store.close();
    // What the previous build stored: its own hashes (here: none that match), fingerprint version 4,
    // schema version 7.
    const db = new DatabaseSync(path);
    db.exec("UPDATE turns SET system_hash = 'old', first_user_hash = 'old', history_hashes = NULL, fp_version = 4; PRAGMA user_version = 7;");
    db.close();
    const { turns } = replay(fixture.requests.slice(4), path, false);
    expect(turns[0].diagnosis.prevTurnIndex).toBe(4);
    expect(turns[0].diagnosis.compaction).toMatchObject({ confidence: "possible", evidenceGaps: [] });
  });
});
