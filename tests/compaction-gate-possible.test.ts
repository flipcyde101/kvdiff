import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CI_GATE_EXIT_CODES, evaluateCiGates, evaluateSessionGates } from "../src/cli.js";
import { KvStore } from "../src/store.js";
import { compactionStructureShown } from "../src/report/measure-labels.js";
import type { CacheDiagnosis, CompactionFacts, SessionSummary, TokenUsage } from "../src/types.js";
import { CC_SUMMARY_OPENING, SESSION_A, claudeCodeMetadata } from "./helpers/claude-code.js";
import { confirmed, possible, turn } from "./helpers/field-fixtures.js";

// --fail-on-compaction asks whether the agent compacted its context. The session's compactionCount
// counts only compactions whose cache accounting is confirmed (kind COMPACTED), and a real
// compaction is usually reported as a possible one: the request has an agent's own compaction
// structure, but the provider's token counts cannot show the kept part was served from cache. The
// gate must not pass on such a run.

// Astra r9 8A03: the gate needs every recorded turn, so the stand-in session records no more
// turns than the shortest list a case supplies (two).
const summary = (over: Partial<SessionSummary> = {}): SessionSummary =>
  ({ turnCount: 2, breakCount: 0, compactionCount: 0, weightedCacheHitRate: 0.9, ...over }) as unknown as SessionSummary;
const gates = { failOnBreak: false, failOnCompaction: true };
const withGaps = (evidenceGaps: CompactionFacts["evidenceGaps"]): CompactionFacts => ({ ...possible, evidenceGaps });
/** A turn that counted nothing and carries a possible-compaction note. */
const noted = (turnIndex: number, compaction: CompactionFacts, d: Partial<CacheDiagnosis> = {}) =>
  turn(turnIndex, { kind: "NONE", byteOffset: null, jsonPath: null, wastedUsd: null, wastedTokens: 0, cacheHitRate: 0.85, compaction, ...d });
const plainHit = (turnIndex: number) =>
  turn(turnIndex, { kind: "NONE", byteOffset: null, jsonPath: null, wastedUsd: 0, wastedTokens: 0, cacheHitRate: 0.97 });

describe("what a possible-compaction note still shows", () => {
  it("an agent's own compaction when only the link or the cache service is unproven", () => {
    expect(compactionStructureShown(withGaps([]))).toBe(true);
    expect(compactionStructureShown(withGaps(["prefix_not_served"]))).toBe(true);
    expect(compactionStructureShown(withGaps(["baseline_not_proven"]))).toBe(true);
    expect(compactionStructureShown(withGaps(["baseline_not_proven", "prefix_not_served"]))).toBe(true);
  });

  it("nothing when a structural check failed, or when the gaps were not recorded", () => {
    for (const gap of ["no_summary_marker", "small_history", "few_replaced", "too_many_new_items", "context_changed"] as const) {
      expect(compactionStructureShown(withGaps([gap]))).toBe(false);
      expect(compactionStructureShown(withGaps(["baseline_not_proven", gap]))).toBe(false);
    }
    expect(compactionStructureShown(withGaps(undefined))).toBe(false);
  });
});

describe("--fail-on-compaction and possible compactions", () => {
  it("passes when no turn is shaped like a compaction", () => {
    expect(evaluateCiGates(summary(), gates, undefined, [plainHit(1), plainHit(2)])).toEqual({ status: "passed", passed: true, reasons: [] });
  });

  it("fails on a confirmed compaction, as before", () => {
    const turns = [plainHit(1), turn(2, { kind: "COMPACTED", compaction: confirmed })];
    expect(evaluateCiGates(summary({ compactionCount: 1 }), gates, undefined, turns)).toEqual({
      status: "failed",
      passed: false,
      reasons: ["context compactions detected (1 > 0)"],
    });
  });

  it("fails when the agent compacted and only the cache accounting is unconfirmed", () => {
    for (const gaps of [[], ["prefix_not_served"], ["baseline_not_proven"]] as Array<NonNullable<CompactionFacts["evidenceGaps"]>>) {
      const gate = evaluateCiGates(summary(), gates, undefined, [plainHit(1), noted(5, withGaps(gaps))]);
      expect(gate.status).toBe("failed");
      expect(gate.reasons).toEqual(["context compactions detected (1 > 0; 1 reported as a possible compaction: turn 5)"]);
    }
  });

  it("counts confirmed and possible compactions together", () => {
    const turns = [turn(2, { kind: "COMPACTED", compaction: confirmed }), noted(5, withGaps([])), noted(9, withGaps(["prefix_not_served"]), { kind: "HISTORY_MUTATED" })];
    const gate = evaluateCiGates(summary({ compactionCount: 1 }), gates, undefined, turns);
    expect(gate.status).toBe("failed");
    expect(gate.reasons).toEqual(["context compactions detected (3 > 0; 2 reported as possible compactions: turns 5, 9)"]);
  });

  it("an incomplete generation whose request is a compaction still fails the gate", () => {
    const cut = { ...noted(4, withGaps([])), generationStatus: "provider_error" as const };
    expect(evaluateCiGates(summary(), gates, undefined, [cut]).status).toBe("failed");
  });

  it("is insufficient data, never a pass, when a turn is only shaped like a compaction", () => {
    for (const compaction of [possible, withGaps(["few_replaced"]), withGaps(undefined)]) {
      const gate = evaluateCiGates(summary(), gates, undefined, [plainHit(1), noted(7, compaction)]);
      expect(gate.status).toBe("insufficient_data");
      expect(gate.passed).toBe(false);
      expect(gate.reasons).toEqual([
        "--fail-on-compaction cannot be checked: turn 7 is shaped like a context compaction, but the evidence is partial (possible compaction)",
      ]);
    }
    expect(CI_GATE_EXIT_CODES.insufficient_data).toBe(3);
  });

  it("a failure outranks insufficient data, and both are named", () => {
    const gate = evaluateCiGates(summary(), gates, undefined, [noted(5, withGaps([])), noted(7, possible), noted(8, possible)]);
    expect(gate.status).toBe("failed");
    expect(gate.reasons).toEqual([
      "context compactions detected (1 > 0; 1 reported as a possible compaction: turn 5)",
      "--fail-on-compaction cannot be checked: turns 7, 8 are shaped like a context compaction, but the evidence is partial (possible compaction)",
    ]);
  });

  it("leaves the other gates alone", () => {
    const turns = [plainHit(1), noted(5, withGaps([])), noted(7, possible)];
    expect(evaluateCiGates(summary(), { failOnBreak: true, minHitRate: 80 }, undefined, turns).status).toBe("passed");
  });
});

describe("wrap mode judges the gates on the stored session and its turns", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
  });

  const usage: TokenUsage = { inputTokens: 10, cacheReadTokens: 900, cacheWriteTokens: 90, outputTokens: 5, totalPromptTokens: 1000 };
  function record(store: KvStore, text: string, diagnosis: Partial<CacheDiagnosis>): void {
    const at = 1_767_300_000_000 + store.getSessionTurnSummaries("s").length * 30_000;
    store.recordTurn({
      sessionId: "s",
      turnIndex: store.getSessionTurnSummaries("s").length + 1,
      timestampMs: at + 500,
      requestStartedMs: at,
      provider: "anthropic",
      endpoint: "/v1/messages",
      model: "claude-sonnet-4-5",
      statusCode: 200,
      latencyMs: 500,
      healed: false,
      healChanges: [],
      usage,
      diagnosis: {
        kind: "NONE",
        byteOffset: null,
        jsonPath: null,
        prevSnippet: "",
        currSnippet: "",
        summary: "",
        wastedUsd: 0,
        wastedTokens: 0,
        cacheHitRate: 0.9,
        ...diagnosis,
      },
      rawRequestBody: JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: text }] }),
    });
  }

  function session(): KvStore {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    store.createSession({ id: "s", label: "run", healed: false });
    record(store, "first", { kind: "FIRST_TURN", cacheHitRate: null });
    record(store, "second", {});
    return store;
  }

  it("a run without a compaction passes", () => {
    expect(evaluateSessionGates(session(), "s", gates).status).toBe("passed");
  });

  it("a run whose only compaction is reported as possible fails --fail-on-compaction", () => {
    const store = session();
    record(store, "third", { wastedUsd: null, compaction: withGaps([]) });
    const stored = store.getSessionTurnSummaries("s")[2].diagnosis.compaction;
    expect(stored).toMatchObject({ confidence: "possible", evidenceGaps: [] });
    expect(store.getSessionSummary("s")!.compactionCount).toBe(0);
    const gate = evaluateSessionGates(store, "s", gates);
    expect(gate.status).toBe("failed");
    expect(gate.reasons[0]).toContain("turn 3");
    // The same run under the other gates is not judged on it.
    expect(evaluateSessionGates(store, "s", { failOnBreak: true }).status).toBe("passed");
  });
});

describe("the built CLI: --fail-on-compaction on a run whose agent compacted", () => {
  const cliPath = resolve(process.cwd(), "dist", "cli.js");
  beforeAll(() => {
    if (!existsSync(cliPath)) throw new Error("dist/cli.js is missing: run npm run build first");
  });
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  // A Claude Code conversation as it reaches Anthropic: long tool descriptions and system prompt,
  // text-part messages, the session in metadata.user_id. About four bytes of request JSON are one
  // token, so the provider's counts cannot show where a cache read ended.
  const SENTENCE = "Use the specialized tools over shell commands, read a file before changing it, and report failures plainly. ";
  const tools = ["Task", "Bash", "Glob", "Grep", "Read", "Edit", "Write", "WebFetch"].map((name) => ({
    name,
    description: `${name}: ${SENTENCE.repeat(12)}`,
    input_schema: { type: "object", properties: { input: { type: "string", description: SENTENCE } }, required: ["input"] },
  }));
  const systemBlocks = (breakpoints: boolean) =>
    ["You are Claude Code, Anthropic's official CLI for Claude.", `You help users with software engineering tasks. ${SENTENCE.repeat(40)}`].map(
      (text) => ({ type: "text", text, ...(breakpoints ? { cache_control: { type: "ephemeral" } } : {}) })
    );
  const message = (i: number) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: i === 0 ? "The checkout webhook charges some customers twice. Find the race." : `Step ${i}: ${SENTENCE.repeat(3)}` }],
  });
  const history = (n: number) => Array.from({ length: n }, (_, i) => message(i));
  const SUMMARIZE = { role: "user", content: [{ type: "text", text: "Your task is to create a detailed summary of the conversation so far." }] };
  const SUMMARY = {
    role: "user",
    content: [{ type: "text", text: `${CC_SUMMARY_OPENING}\nAnalysis:\nThe user asked to fix a duplicate charge. ${SENTENCE.repeat(30)}` }],
  };
  const NEXT = { role: "user", content: [{ type: "text", text: "Now add the regression test." }] };
  const conversation = (breakpoints: boolean, compacts: boolean): unknown[] =>
    [history(1), history(21), history(41), ...(compacts ? [[...history(41), SUMMARIZE], [SUMMARY, NEXT]] : [history(43)])].map((messages) => ({
      model: "claude-sonnet-4-5",
      max_tokens: 1024,
      metadata: claudeCodeMetadata(SESSION_A),
      system: systemBlocks(breakpoints),
      tools,
      messages,
    }));

  /**
   * Mock Anthropic upstream. It counts about four bytes a token and reads from its cache what the
   * real one would: the previous prompt on a follow-up, the tools and system prompt after a compaction.
   */
  async function mockAnthropic(): Promise<string> {
    const tokens = (v: unknown) => Math.round(Buffer.byteLength(JSON.stringify(v), "utf8") / 4);
    let previousPrompt = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string; tools: unknown; system: unknown; messages: Array<{ content: Array<{ text: string }> }> };
        const kept = tokens({ tools: body.tools, system: body.system });
        const prompt = kept + tokens(body.messages);
        const compacted = body.messages[0].content[0].text.startsWith(CC_SUMMARY_OPENING);
        const read = previousPrompt === 0 ? 0 : compacted ? kept : previousPrompt;
        previousPrompt = prompt;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "msg_synthetic",
            type: "message",
            role: "assistant",
            model: body.model,
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 3, cache_read_input_tokens: read, cache_creation_input_tokens: prompt - read - 3, output_tokens: 40 },
          })
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no address");
    return `http://127.0.0.1:${addr.port}`;
  }

  // The wrapped command: sends each request of the conversation in turn and exits after the last reply.
  const client = `
    (async () => {
      const bodies = JSON.parse(require("node:fs").readFileSync(process.env.KVDIFF_TEST_BODIES, "utf8"));
      for (const body of bodies) {
        const res = await fetch(new URL("/v1/messages", process.env.ANTHROPIC_BASE_URL), {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": "synthetic-only", "anthropic-version": "2023-06-01" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        await res.text();
        if (!res.ok) throw new Error("status " + res.status);
      }
    })().catch((err) => { console.error(err); process.exitCode = 1; });
  `;

  async function runWrapped(bodies: unknown[], gateArgs: string[]): Promise<{ code: number | null; stderr: string }> {
    const upstream = await mockAnthropic();
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-compaction-gate-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const bodiesPath = join(dir, "bodies.json");
    writeFileSync(bodiesPath, JSON.stringify(bodies), "utf8");
    const child = spawn(
      process.execPath,
      [
        "--require",
        resolve(process.cwd(), "tests", "fixtures", "loopback-only.cjs"),
        cliPath,
        "--db",
        join(dir, "kv.db"),
        "--upstream-anthropic",
        upstream,
        ...gateArgs,
        "--",
        process.execPath,
        "-e",
        client,
      ],
      {
        env: { ...process.env, ANTHROPIC_BASE_URL: "", KVDIFF_HOME: join(dir, "home"), KVDIFF_TEST_BODIES: bodiesPath },
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      }
    );
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c.toString()));
    const timer = setTimeout(() => child.kill(), 30_000);
    const code = await new Promise<number | null>((res, rej) => {
      child.once("error", rej);
      child.once("close", res);
    }).finally(() => clearTimeout(timer));
    return { code, stderr };
  }

  it.each([
    ["with Claude Code's cache breakpoints on the system prompt", true],
    ["without a breakpoint on the kept part", false],
  ])("exits 2 %s", async (_name, breakpoints) => {
    const { code, stderr } = await runWrapped(conversation(breakpoints, true), ["--fail-on-compaction"]);
    expect(stderr).toContain("Session complete: 5 turns");
    expect(stderr).toContain("CI gate failed: context compactions detected (1 > 0");
    expect(code, stderr).toBe(CI_GATE_EXIT_CODES.failed);
  }, 40_000);

  it("exits 0 when the same conversation goes on without a compaction", async () => {
    const { code, stderr } = await runWrapped(conversation(true, false), ["--fail-on-compaction"]);
    expect(stderr).toContain("Session complete: 4 turns");
    expect(code, stderr).toBe(0);
  }, 40_000);
});
