import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { spawn } from "node:child_process";
import http from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { KvStore } from "../src/store.js";
import { CI_GATE_EXIT_CODES, evaluateCiGates } from "../src/cli.js";
import type { CacheBreakKind, TokenUsage } from "../src/types.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function newStore(sessionId: string): KvStore {
  const store = new KvStore(":memory:");
  cleanups.push(() => store.close());
  store.createSession({ id: sessionId, label: "gate test", healed: false });
  return store;
}

function addTurn(
  store: KvStore,
  sessionId: string,
  turnIndex: number,
  kind: CacheBreakKind,
  prompt: number,
  read: number,
  extra: Partial<TokenUsage> = {}
): void {
  const unavailable = kind === "USAGE_UNAVAILABLE";
  store.recordTurn({
    sessionId,
    turnIndex,
    timestampMs: 1_766_000_000_000 + turnIndex * 1_000,
    provider: "openai",
    endpoint: "/v1/chat/completions",
    model: "gpt-5.4",
    statusCode: 200,
    latencyMs: 50,
    healed: false,
    healChanges: [],
    usage: {
      inputTokens: prompt - read,
      cacheReadTokens: read,
      cacheWriteTokens: 0,
      outputTokens: 20,
      totalPromptTokens: prompt,
      usageAvailable: !unavailable,
      ...extra,
    },
    costUsd: 0.01,
    diagnosis: {
      kind,
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "",
      wastedUsd: unavailable ? null : 0,
      cacheHitRate: unavailable ? null : prompt > 0 ? read / prompt : 0,
    },
    rawRequestBody: `{"messages":[{"role":"user","content":"${turnIndex}"}]}`,
  });
}

describe("M5: weighted hit rate excludes every warm-up and unmeasured turn", () => {
  it("a 100k-token cold helper does not drag a 9k/10k hit down to 8%", () => {
    const store = newStore("helper");
    addTurn(store, "helper", 1, "FIRST_TURN", 10_000, 0); // main conversation warms up
    addTurn(store, "helper", 2, "FIRST_TURN", 100_000, 0); // cold helper conversation
    addTurn(store, "helper", 3, "NONE", 10_000, 9_000); // main conversation hits
    const s = store.getSessionSummary("helper")!;
    expect(s.weightedCacheHitRate).toBeCloseTo(0.9, 10);
    expect(s.avgCacheHitRate).toBeCloseTo(0.9, 10);
    expect(s.hitRateTurnCount).toBe(1);
    expect(store.listSessions()[0].weightedCacheHitRate).toBeCloseTo(0.9, 10);
  });

  it("weights by prompt size across several warm-ups, which a simple average would not", () => {
    const store = newStore("multi");
    addTurn(store, "multi", 1, "FIRST_TURN", 10_000, 0);
    addTurn(store, "multi", 2, "NONE", 10_000, 9_000);
    addTurn(store, "multi", 3, "FIRST_TURN", 200_000, 0);
    addTurn(store, "multi", 4, "HISTORY_MUTATED", 50_000, 20_000);
    addTurn(store, "multi", 5, "USAGE_UNAVAILABLE", 0, 0);
    const s = store.getSessionSummary("multi")!;
    expect(s.hitRateTurnCount).toBe(2);
    expect(s.weightedCacheHitRate).toBeCloseTo(29_000 / 60_000, 10);
    expect(s.avgCacheHitRate).toBeCloseTo((0.9 + 0.4) / 2, 10);
  });

  it("a session with only warm-ups and unavailable usage has no hit rate, not 0%", () => {
    const store = newStore("unmeasured");
    addTurn(store, "unmeasured", 1, "FIRST_TURN", 10_000, 0);
    addTurn(store, "unmeasured", 2, "USAGE_UNAVAILABLE", 0, 0);
    addTurn(store, "unmeasured", 3, "USAGE_UNAVAILABLE", 0, 0);
    const s = store.getSessionSummary("unmeasured")!;
    expect(s.hitRateTurnCount).toBe(0);
    expect(s.weightedCacheHitRate).toBeNull();
    expect(s.avgCacheHitRate).toBeNull();
  });
});

describe("M5: CI gates", () => {
  it("documents distinct exit codes for a failed gate and for insufficient data", () => {
    expect(CI_GATE_EXIT_CODES).toEqual({ failed: 2, insufficient_data: 3 });
  });

  it("passes and fails --min-hit-rate on the weighted rate of eligible turns", () => {
    const store = newStore("rate");
    addTurn(store, "rate", 1, "FIRST_TURN", 10_000, 0);
    addTurn(store, "rate", 2, "FIRST_TURN", 100_000, 0);
    addTurn(store, "rate", 3, "NONE", 10_000, 9_000);
    const s = store.getSessionSummary("rate");
    expect(evaluateCiGates(s, { failOnBreak: false, minHitRate: 85 })).toMatchObject({ status: "passed", passed: true });
    const fail = evaluateCiGates(s, { failOnBreak: false, minHitRate: 95 });
    expect(fail.status).toBe("failed");
    expect(fail.passed).toBe(false);
    expect(fail.reasons[0]).toContain("90.0% is below --min-hit-rate 95%");
  });

  it("returns insufficient_data instead of failing on synthetic zeros from unavailable usage", () => {
    const store = newStore("nousage");
    addTurn(store, "nousage", 1, "USAGE_UNAVAILABLE", 0, 0);
    addTurn(store, "nousage", 2, "USAGE_UNAVAILABLE", 0, 0);
    const gate = evaluateCiGates(store.getSessionSummary("nousage"), { failOnBreak: false, minHitRate: 50 });
    expect(gate.status).toBe("insufficient_data");
    expect(gate.passed).toBe(false);
    expect(gate.reasons[0]).toMatch(/no turns with measured cache usage/);
  });

  it("returns insufficient_data instead of silently passing when nothing was recorded", () => {
    const store = newStore("empty");
    expect(evaluateCiGates(store.getSessionSummary("empty"), { failOnBreak: false, minHitRate: 50 }).status).toBe(
      "insufficient_data"
    );
    expect(evaluateCiGates(null, { failOnBreak: false, minHitRate: 50 }).status).toBe("insufficient_data");
  });

  it("keeps --fail-on-break behaviour: breaks fail, no breaks pass, and a failure outranks missing data", () => {
    const store = newStore("breaks");
    addTurn(store, "breaks", 1, "USAGE_UNAVAILABLE", 0, 0);
    expect(evaluateCiGates(store.getSessionSummary("breaks"), { failOnBreak: true })).toMatchObject({ status: "passed" });
    // no session or no recorded turn: nothing was judged, so --fail-on-break cannot pass
    expect(evaluateCiGates(null, { failOnBreak: true })).toMatchObject({ status: "insufficient_data" });
    addTurn(store, "breaks", 2, "VOLATILE_SYSTEM", 10_000, 0);
    const gate = evaluateCiGates(store.getSessionSummary("breaks"), { failOnBreak: true, minHitRate: 50 });
    expect(gate.status).toBe("failed");
    expect(gate.reasons.join("; ")).toContain("cache breaks detected (1 > 0)");
  });
});

describe("M5/N3: empty runs and failed recordings never pass a gate", () => {
  it("--fail-on-break alone with zero recorded turns is insufficient data, not a pass", () => {
    const store = newStore("zero");
    const gate = evaluateCiGates(store.getSessionSummary("zero"), { failOnBreak: true });
    expect(gate.status).toBe("insufficient_data");
    expect(gate.reasons[0]).toMatch(/--fail-on-break cannot be checked: no turns were recorded/);
  });

  it("--fail-on-compaction alone with zero recorded turns is insufficient data, not a pass", () => {
    const store = newStore("zero-c");
    const gate = evaluateCiGates(store.getSessionSummary("zero-c"), { failOnBreak: false, failOnCompaction: true });
    expect(gate.status).toBe("insufficient_data");
    expect(gate.reasons[0]).toMatch(/--fail-on-compaction cannot be checked: no turns were recorded/);
  });

  it("a recording that failed or a 2xx response that could not be read makes a passing gate insufficient", () => {
    const store = newStore("rec");
    addTurn(store, "rec", 1, "FIRST_TURN", 10_000, 0);
    addTurn(store, "rec", 2, "NONE", 1_000, 9_500);
    addTurn(store, "rec", 3, "NONE", 1_000, 9_500);
    const s = store.getSessionSummary("rec");
    const gates = { failOnBreak: true, minHitRate: 80 };
    expect(evaluateCiGates(s, gates, { drained: true, pending: 0, failed: 0, unreadable: 0 }).status).toBe("passed");
    const failed = evaluateCiGates(s, gates, { drained: true, pending: 0, failed: 1, unreadable: 0 });
    expect(failed.status).toBe("insufficient_data");
    expect(failed.reasons.join("; ")).toMatch(/1 turn recording\(s\) failed/);
    const unreadable = evaluateCiGates(s, gates, { drained: true, pending: 0, failed: 0, unreadable: 2 });
    expect(unreadable.status).toBe("insufficient_data");
    expect(unreadable.reasons.join("; ")).toMatch(/2 successful response\(s\) could not be read/);
    const pending = evaluateCiGates(s, gates, { drained: false, pending: 1, failed: 0, unreadable: 0 });
    expect(pending.status).toBe("insufficient_data");
    // a measured failure still outranks missing data
    addTurn(store, "rec", 4, "VOLATILE_SYSTEM", 10_000, 0);
    expect(evaluateCiGates(store.getSessionSummary("rec"), gates, { drained: true, pending: 0, failed: 3, unreadable: 0 }).status).toBe(
      "failed"
    );
  });
});

describe("M5: wrapper exit codes from the built CLI", () => {
  const cliPath = resolve(process.cwd(), "dist", "cli.js");
  beforeAll(() => {
    if (!existsSync(cliPath)) throw new Error("dist/cli.js is missing: run npm run build first");
  });

  /** Mock OpenAI upstream answering each call with the next usage block (null = no usage at all). */
  async function mockUpstream(usages: Array<Record<string, unknown> | null>): Promise<string> {
    let call = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const usage = usages[Math.min(call++, usages.length - 1)];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: `r${call}`, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }], ...(usage ? { usage } : {}) }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no address");
    return `http://127.0.0.1:${addr.port}`;
  }

  // The child sends two turns of one conversation and only exits after both responses arrived.
  const client = `
    (async () => {
      const base = process.env.OPENAI_BASE_URL.replace(/\\/$/, "");
      const send = (messages) => fetch(base + "/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer synthetic-only" },
        body: JSON.stringify({ model: "gpt-5.4", messages }),
        signal: AbortSignal.timeout(5000),
      }).then((r) => r.text());
      await send([{ role: "user", content: "hello" }]);
      await send([{ role: "user", content: "hello" }, { role: "assistant", content: "ok" }, { role: "user", content: "more" }]);
    })().catch(() => { process.exitCode = 1; });
  `;

  async function runWrapped(upstream: string, gateArgs: string[]): Promise<{ code: number | null; stderr: string }> {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-gate-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const child = spawn(
      process.execPath,
      [
        "--require",
        resolve(process.cwd(), "tests", "fixtures", "loopback-only.cjs"),
        cliPath,
        "--db",
        join(dir, "kv.db"),
        "--upstream-openai",
        upstream,
        ...gateArgs,
        "--",
        process.execPath,
        "-e",
        client,
      ],
      { env: { ...process.env, OPENAI_BASE_URL: "", OPENAI_API_BASE: "" }, stdio: ["ignore", "ignore", "pipe"], windowsHide: true }
    );
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c.toString()));
    const timer = setTimeout(() => child.kill(), 20_000);
    const code = await new Promise<number | null>((res, rej) => {
      child.once("error", rej);
      child.once("close", res);
    }).finally(() => clearTimeout(timer));
    return { code, stderr };
  }

  const warm = { prompt_tokens: 10_000, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } };

  it("exits 0 when the weighted hit rate clears --min-hit-rate", async () => {
    const url = await mockUpstream([warm, { prompt_tokens: 10_500, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 9_984 } }]);
    const { code, stderr } = await runWrapped(url, ["--min-hit-rate", "80"]);
    expect(code, stderr).toBe(0);
  });

  it("exits 2 when the measured hit rate is below --min-hit-rate", async () => {
    const url = await mockUpstream([warm, { prompt_tokens: 10_500, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } }]);
    const { code, stderr } = await runWrapped(url, ["--min-hit-rate", "80"]);
    expect(code, stderr).toBe(2);
    expect(stderr).toContain("CI gate failed");
  });

  it("exits 3 with insufficient data when the provider reported no usage", async () => {
    const url = await mockUpstream([null]);
    const { code, stderr } = await runWrapped(url, ["--min-hit-rate", "80"]);
    expect(code, stderr).toBe(3);
    expect(stderr).toContain("insufficient data");
  });
});
