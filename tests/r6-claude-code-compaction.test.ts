import { afterEach, describe, expect, it } from "vitest";
import { KvStore } from "../src/store.js";
import type { NewTurn } from "../src/store.js";
import { diagnoseCacheBreak } from "../src/diff/diagnose.js";
import { detectCompaction } from "../src/diff/compaction.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import type { CacheDiagnosis, TokenUsage, TurnRecord } from "../src/types.js";
import { CC_SUMMARY_OPENING, SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";

/**
 * A realistic Claude Code auto-compaction, as it reaches Anthropic: ~16 tools with long
 * descriptions and a two-block system prompt (both blocks marked with cache_control, as Claude Code
 * sends them), user messages as text-part lists with the breakpoint on the newest part, the
 * summarization call appended to the full history, then the continuation: Claude Code's summary as
 * the first item and the user's next prompt. Anthropic served the system prompt and tools from
 * cache (cache reads exactly cover them) and wrote the summary and the prompt once more.
 *
 * Token counts are what the Messages API reports for such a request: about 4 bytes of this JSON per
 * token. The point of the fixture is that tokens, not bytes, are what the provider counts: the kept
 * part's byte length is about four times its token count.
 *
 * Seventh review (Astra T01, R04; Neon N09): the counts say how many tokens were read, not where the
 * read ended, so nothing here can show that the ~20k-token kept part was served in full. Such a turn
 * is a possible compaction with nothing counted and an unmeasured loss: never a confirmed COMPACTED
 * (a breakpoint and a lifetime prove no service), never a counted miss (missing proof is not a
 * measured shortfall). Only a proven shortfall is counted.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const SENTENCES = [
  "Use this tool when the task needs it, and prefer the specialized tools over shell commands for file operations.",
  "Always use absolute paths; relative paths are resolved against the working directory and may not point where you expect.",
  "When several independent calls are needed, send them in one message so they run in parallel.",
  "Never guess at file contents: read the file first, then change only the lines the task requires.",
  "Results longer than the output limit are truncated, so narrow the query before running it again.",
  "Quote paths that contain spaces, and avoid interactive flags that wait for input that will never arrive.",
  "If the command fails, read the error, fix the cause, and do not retry the same call unchanged.",
  "Respect the user's permission settings: a denied call means the user declined it.",
  "Keep the output focused on what the user asked for, and report failures plainly with their output.",
  "Large files can be read in parts with an offset and a limit instead of all at once.",
];
const prose = (seed: number, sentences: number): string =>
  Array.from({ length: sentences }, (_, i) => SENTENCES[(seed * 7 + i * 3) % SENTENCES.length]).join(" ");

const TOOL_NAMES = [
  "Task", "Bash", "Glob", "Grep", "LS", "ExitPlanMode", "Read", "Edit", "MultiEdit", "Write",
  "NotebookEdit", "WebFetch", "TodoWrite", "WebSearch", "BashOutput", "KillShell",
];
const tools = TOOL_NAMES.map((name, i) => ({
  name,
  description: `${name}: ${prose(i, 30)}`,
  input_schema: {
    type: "object",
    properties: {
      [i % 2 === 0 ? "command" : "file_path"]: { type: "string", description: prose(i + 3, 2) },
      description: { type: "string", description: prose(i + 5, 1) },
      timeout: { type: "number", description: "Optional timeout in milliseconds (max 600000)." },
    },
    required: [i % 2 === 0 ? "command" : "file_path"],
    additionalProperties: false,
    $schema: "http://json-schema.org/draft-07/schema#",
  },
}));
const system = [
  { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } },
  { type: "text", text: `You are an interactive CLI tool that helps users with software engineering tasks. ${prose(99, 110)}`, cache_control: { type: "ephemeral" } },
];

type Part = { type: "text"; text: string; cache_control?: { type: "ephemeral" } };
type Msg = { role: "user" | "assistant"; content: Part[] };
const turnText = (i: number): string =>
  i === 0
    ? "The checkout webhook charges some customers twice. Find the race and fix it with a regression test."
    : i % 2 === 1
      ? `I'll look at step ${i}. ${prose(i, 6)}`
      : `Step ${i} output: the handler ran, ${prose(i + 1, 5)}`;
/** Claude Code moves the breakpoint to the newest part each turn (not part of the history hashes). */
const withBreakpoint = (msgs: Msg[]): Msg[] =>
  msgs.map((m, i) =>
    i === msgs.length - 1
      ? { ...m, content: m.content.map((p, j) => (j === m.content.length - 1 ? { ...p, cache_control: { type: "ephemeral" as const } } : p)) }
      : m
  );
const history = (n: number): Msg[] =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: [{ type: "text", text: turnText(i) }] }));
const SUMMARIZE: Msg = {
  role: "user",
  content: [{ type: "text", text: "Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions." }],
};
const SUMMARY: Msg = {
  role: "user",
  content: [{
    type: "text",
    text:
      `${CC_SUMMARY_OPENING}\nAnalysis:\nThe user asked to fix a duplicate charge in the checkout webhook. ` +
      `${prose(42, 120)}\n\nPlease continue the conversation from where we left it off without asking the user any further questions.`,
  }],
};
const NEXT: Msg = { role: "user", content: [{ type: "text", text: "Now add the regression test that replays the same webhook twice in parallel." }] };

const meta = claudeCodeMetadata(SESSION_A);
const request = (messages: Msg[], sys: unknown[] = system) => ({ model: "claude-sonnet-4-5", max_tokens: 32_000, metadata: meta, system: sys, tools, messages: withBreakpoint(messages) });
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");
/** About 4 bytes of request JSON per reported token. */
const tokens = (v: unknown) => Math.round(bytes(v) / 4);

// What the Messages API reports: cache_control is not text, so the prefix is counted without it.
const KEPT_TOKENS = tokens({ tools, system: system.map(({ text, type }) => ({ type, text })) });
const promptTokens = (messages: Msg[]) => KEPT_TOKENS + tokens(messages);

let clock = 1_767_200_000_000;
function record(store: KvStore, body: unknown, usage: TokenUsage, afterMs = 20_000): TurnRecord {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const fp = extractConversationFingerprint("anthropic", raw);
  clock += afterMs;
  const at = clock;
  const model = "claude-sonnet-4-5";
  const diagnose = (prev: TurnRecord | null): CacheDiagnosis =>
    diagnoseCacheBreak({ provider: "anthropic", prevTurn: prev, currBody: raw, currModel: model, currTimestampMs: at + 900, currRequestStartMs: at, currUsage: usage });
  return store.recordTurnAtomic(
    "s",
    "anthropic",
    fp,
    (prev, turnIndex): NewTurn => ({
      sessionId: "s", turnIndex, timestampMs: at + 900, requestStartedMs: at, provider: "anthropic", endpoint: "/v1/messages",
      model, statusCode: 200, latencyMs: 900, healed: false, healChanges: [], usage,
      diagnosis: diagnose(prev), rawRequestBody: raw.toString("utf8"),
    }),
    { requestStartedMs: at, diagnose }
  );
}

/** A follow-up served from cache up to the previous request's prompt, the rest written once. */
const followUp = (prevTotal: number, total: number): TokenUsage => ({
  inputTokens: 3, cacheReadTokens: prevTotal, cacheWriteTokens: total - prevTotal - 3, outputTokens: 400, totalPromptTokens: total,
});

interface Variant {
  /** Time from the summarization call's start to the continuation's start. */
  afterMs?: number;
  /** System prompt of the summarization call and the continuation. */
  summarizeSystem?: unknown[];
  afterSystem?: unknown[];
  /** Cache reads of the continuation (default: exactly the kept part). */
  afterRead?: number;
}

function runConversation(v: Variant = {}) {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: "s", label: "claude", healed: false });
  const first = promptTokens(history(1));
  const t1 = record(store, request(history(1)), { inputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: first - 3, outputTokens: 400, totalPromptTokens: first });
  let prevTotal = first;
  const turns = [t1];
  for (const n of [21, 41]) {
    const total = promptTokens(history(n));
    turns.push(record(store, request(history(n)), followUp(prevTotal, total)));
    prevTotal = total;
  }
  const summarizeTotal = promptTokens([...history(41), SUMMARIZE]);
  const summarize = record(store, request([...history(41), SUMMARIZE], v.summarizeSystem), followUp(prevTotal, summarizeTotal));
  const afterMessages = [SUMMARY, NEXT];
  const afterTotal = promptTokens(afterMessages);
  const read = v.afterRead ?? KEPT_TOKENS;
  const afterUsage: TokenUsage = {
    inputTokens: 3,
    cacheReadTokens: read,
    cacheWriteTokens: afterTotal - read - 3,
    outputTokens: 600,
    totalPromptTokens: afterTotal,
  };
  const compacted = record(store, request(afterMessages, v.afterSystem), afterUsage, v.afterMs);
  return { store, turns: [...turns, summarize], summarize, compacted, afterUsage };
}

/** A possible compaction whose kept part's service is unknown: nothing counted, the loss unmeasured. */
function unmeasured(d: CacheDiagnosis): void {
  expect(d.kind).toBe("NONE");
  expect(d.compaction).toMatchObject({ confidence: "possible", expected: false, evidenceGaps: [], prefixService: "unknown", recacheUsd: null });
  expect(d.wastedTokens).toBe(0);
  expect(d.wastedUsd).toBeNull();
  expect(d.summary).toMatch(/^Possible context compaction/);
}

describe("a realistic Claude Code compaction", () => {
  it("the fixture is realistic: the kept part is ~20k tokens and ~4x as many bytes", () => {
    const shape = detectCompaction("anthropic", request([...history(41), SUMMARIZE]), request([SUMMARY, NEXT]))!;
    expect(shape.gaps).toEqual([]);
    expect(KEPT_TOKENS).toBeGreaterThan(15_000);
    expect(KEPT_TOKENS).toBeLessThan(30_000);
    expect(shape.keptPrefixBytes).toBeGreaterThan(3.5 * KEPT_TOKENS);
  });

  it("is a possible compaction with nothing counted: the counts cannot show the kept part was served", () => {
    const { store, turns, summarize, compacted, afterUsage } = runConversation();
    for (const t of turns.slice(1)) expect(t.diagnosis.wastedTokens).toBe(0);
    const d = compacted.diagnosis;
    unmeasured(d);
    // Still compared with the conversation it continues, not turned into a warm-up.
    expect(d.prevTurnIndex).toBe(summarize.turnIndex);
    expect(d.compaction).toMatchObject({
      messagesBefore: 42,
      messagesAfter: 2,
      keptMessages: 0,
      keptPrefixTokens: KEPT_TOKENS,
      uncachedTokens: afterUsage.inputTokens + afterUsage.cacheWriteTokens,
      cacheWriteTokens: afterUsage.cacheWriteTokens,
    });
    const s = store.getSessionSummary("s")!;
    expect(s.compactionCount).toBe(0);
    expect(s.breakCount).toBe(0);
    expect(s.totalWastedTokens).toBe(0);
    expect(s.compactionRecacheTokens).toBe(0);
    // The loss on the kept part, if there was one, is unmeasured: the known losses stay $0 and the
    // session total is not a known figure.
    expect(s.knownWastedUsd).toBe(0);
    expect(s.totalWastedUsd).toBeNull();
    expect(s.unpricedWasteTurnCount).toBe(0);
    // Its real cache reads still count in the hit rate.
    expect(compacted.diagnosis.cacheHitRate).toBeCloseTo(KEPT_TOKENS / afterUsage.totalPromptTokens, 10);
  });

  it("later compactions stay compared with the turn they compact (one chain through unmeasured ones)", () => {
    const { store, compacted } = runConversation();
    const text = (t: string): Msg => ({ role: "user", content: [{ type: "text", text: t }] });
    const servedKept = (messages: Msg[]): TokenUsage => {
      const total = promptTokens(messages);
      return { inputTokens: 3, cacheReadTokens: KEPT_TOKENS, cacheWriteTokens: total - KEPT_TOKENS - 3, outputTokens: 300, totalPromptTokens: total };
    };
    const grown = [SUMMARY, NEXT, ...history(6).slice(1)];
    const g = record(store, request(grown), followUp(promptTokens([SUMMARY, NEXT]), promptTokens(grown)));
    expect(g.diagnosis.prevTurnIndex).toBe(compacted.turnIndex);
    // A second compaction: the summary, three restored files and the next prompt.
    const second: Msg[] = [
      text(`${CC_SUMMARY_OPENING} the regression test now passes. ${prose(7, 120)}`),
      text(`Restored file src/webhooks/stripe.ts: ${prose(11, 8)}`),
      text(`Restored file src/webhooks/lock.ts: ${prose(12, 8)}`),
      text(`Restored file tests/webhooks.test.ts: ${prose(13, 8)}`),
      text("Now make the lock timeout configurable."),
    ];
    const c2 = record(store, request(second), servedKept(second));
    unmeasured(c2.diagnosis);
    expect(c2.diagnosis.prevTurnIndex).toBe(g.turnIndex);
    // A third straight after it: its predecessor is no ancestor of anything, only the unmeasured
    // compaction of the turn before it, and that links the chain.
    const third: Msg[] = [text(`${CC_SUMMARY_OPENING} the timeout is configurable now. ${prose(9, 120)}`)];
    const c3 = record(store, request(third), servedKept(third));
    unmeasured(c3.diagnosis);
    expect(c3.diagnosis.prevTurnIndex).toBe(c2.turnIndex);
    expect(store.getSessionSummary("s")!.breakCount).toBe(0);
  });
});

describe("absence of proof is neither a measured shortfall nor a confirmation (T01, R04)", () => {
  const MIN = 60_000;
  const unmarkedEnd = [system[0], { type: system[1].type, text: system[1].text }];
  const ttl1h = system.map((b) => ({ ...b, cache_control: { type: "ephemeral", ttl: "1h" } }));

  it("past the 5-minute lifetime of the baseline's breakpoint: the same counts, the same result, no counted loss", () => {
    const soon = runConversation();
    const late = runConversation({ afterMs: 5 * MIN + 1_000 });
    unmeasured(late.compacted.diagnosis);
    expect(late.compacted.diagnosis.compaction).toEqual(soon.compacted.diagnosis.compaction);
    expect(late.store.getSessionSummary("s")!.totalWastedTokens).toBe(0);
    expect(late.store.getSessionSummary("s")!.breakCount).toBe(0);
  });

  it("a 1-hour breakpoint on the kept end proves nothing either", () => {
    unmeasured(runConversation({ afterMs: 40 * MIN, summarizeSystem: ttl1h, afterSystem: ttl1h }).compacted.diagnosis);
  });

  it("no breakpoint on the kept part's last block in this request: the same result", () => {
    unmeasured(runConversation({ afterSystem: unmarkedEnd }).compacted.diagnosis);
  });

  it("no breakpoint there in the baseline: the same result", () => {
    unmeasured(runConversation({ summarizeSystem: unmarkedEnd }).compacted.diagnosis);
  });

  it("reads 3,000 tokens short of the kept part: no confirmed exemption (R04)", () => {
    const { store, compacted } = runConversation({ afterRead: KEPT_TOKENS - 3_000 });
    expect(compacted.diagnosis.kind).not.toBe("COMPACTED");
    expect(compacted.diagnosis.compaction?.expected).toBe(false);
    unmeasured(compacted.diagnosis);
    expect(store.getSessionSummary("s")!.compactionCount).toBe(0);
  });

  it("more uncached than the new items can hold: part of the kept part was not served, a counted miss", () => {
    const { store, summarize, compacted, afterUsage } = runConversation({ afterRead: Math.round(KEPT_TOKENS / 8) });
    const d = compacted.diagnosis;
    expect(d.kind).not.toBe("COMPACTED");
    expect(d.kind).not.toBe("NONE");
    expect(d.compaction).toMatchObject({ confidence: "possible", expected: false, prefixService: "short" });
    expect(d.compaction?.evidenceGaps).toEqual(["prefix_not_served"]);
    expect(d.prevTurnIndex).toBe(summarize.turnIndex);
    const newBytes = detectCompaction("anthropic", request([...history(41), SUMMARIZE]), request([SUMMARY, NEXT]))!.newItemBytes;
    expect(afterUsage.inputTokens + afterUsage.cacheWriteTokens).toBeGreaterThan(newBytes);
    // Only the kept part's proven shortfall is counted (eighth review, B8-01).
    expect(d.wastedTokens).toBe(afterUsage.inputTokens + afterUsage.cacheWriteTokens - newBytes);
    expect(store.getSessionSummary("s")!.breakCount).toBe(1);
  });
});
