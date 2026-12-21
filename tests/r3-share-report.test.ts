import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildShareModel, publicModelLabel, renderHtml, renderMarkdown } from "../src/report/share.js";
import { defaultShareExportIo, exportShareReport } from "../src/report/export.js";
import type { CacheDiagnosis, SessionSummary, TurnSummary } from "../src/types.js";

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "s",
    label: "s",
    command: null,
    healed: false,
    createdAtMs: Date.UTC(2026, 11, 18),
    turnCount: 3,
    avgCacheHitRate: 0.9,
    weightedCacheHitRate: 0.9,
    hitRateTurnCount: 2,
    totalCostUsd: 1,
    knownCostUsd: 1,
    pricedTurnCount: 3,
    localTurnCount: 0,
    unpricedTurnCount: 0,
    unpricedByReason: { unpriced: 0, unmeasured: 0, legacy: 0 },
    priceCoverage: 1,
    totalWastedUsd: 0.04,
    knownWastedUsd: 0.04,
    unpricedWasteTurnCount: 0,
    totalWastedTokens: 4_000,
    totalWastedMs: 0,
    breakCount: 1,
    compactionCount: 0,
    compactionRecacheUsd: 0,
    compactionRecacheTokens: 0,
    cacheReadCostUsd: null,
    cacheWriteCostUsd: null,
    uncachedInputCostUsd: null,
    ...over,
  };
}

function turn(turnIndex: number, d: Partial<CacheDiagnosis>, over: Partial<TurnSummary> = {}): TurnSummary {
  return {
    id: turnIndex,
    sessionId: "s",
    turnIndex,
    timestampMs: Date.UTC(2026, 11, 18) + turnIndex * 60_000,
    provider: "anthropic",
    endpoint: "/v1/messages",
    model: "claude-sonnet-5-5",
    statusCode: 200,
    latencyMs: 100,
    healed: false,
    healChanges: [],
    usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 1 },
    costUsd: 0.01,
    costStatus: "priced",
    ...over,
    diagnosis: {
      kind: "NONE",
      byteOffset: null,
      jsonPath: null,
      prevSnippet: "",
      currSnippet: "",
      summary: "",
      wastedUsd: 0,
      cacheHitRate: 0.9,
      ...d,
    },
  };
}

const build = (s: SessionSummary, turns: TurnSummary[], includeExcerpts = false) =>
  buildShareModel({ session: s, turns }, { includeExcerpts, version: "9.9.9" });

const all = (m: ReturnType<typeof build>) => `${renderMarkdown(m)}\n${renderHtml(m)}`;

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kvdiff-r3-share-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("A01: model identifiers in a default share", () => {
  it("keeps recognised public model names", () => {
    expect(publicModelLabel("claude-sonnet-5-5", "anthropic")).toBe("claude-sonnet-5-5");
    expect(publicModelLabel("gpt-5.4", "openai")).toBe("gpt-5.4");
    expect(publicModelLabel("claude-sonnet-4-5-20250929", "anthropic")).toBe("claude-sonnet-4-5-20250929");
  });

  it("replaces local paths, relative paths and private deployment names with a neutral label", () => {
    expect(publicModelLabel("./clients/Acme/checkpoints/model.gguf", "local-openai")).toBe("local model");
    expect(publicModelLabel("clients/Acme/model.gguf", "openai")).toBe("unlisted model");
    expect(publicModelLabel("acme-prod-gpt4o-eastus", "openai")).toBe("unlisted model");
    expect(publicModelLabel("ollama/acme-finetune:7b", "openai")).toBe("local model");
    expect(publicModelLabel("C:\\models\\acme.gguf", "local-openai")).toBe("local model");

    const m = build(session(), [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }, { provider: "local-openai", model: "./clients/Acme/checkpoints/model.gguf" }),
      turn(2, { kind: "NONE" }, { provider: "openai", model: "acme-prod-gpt4o-eastus" }),
    ]);
    expect(m.models).toEqual(["local model", "unlisted model"]);
    const text = all(m);
    expect(text).not.toMatch(/Acme|acme|checkpoints|gguf|eastus/);
  });

  it("an unknown diagnosis kind gets a generic sentence, never its summary prose", () => {
    const m = build(session(), [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
      turn(2, {
        kind: "FUTURE_KIND" as CacheDiagnosis["kind"],
        summary: "Cache dropped after build-7.corp.acme.net rotated client Zephyr's key at /srv/acme",
        wastedUsd: 0.01,
        wastedTokens: 100,
      }),
      turn(3, { kind: 'BAD<script>"KIND' as CacheDiagnosis["kind"], summary: "secret prose", wastedUsd: 0.01, wastedTokens: 100 }),
    ]);
    const text = all(m);
    expect(text).not.toMatch(/corp|acme|Zephyr|rotated|srv|secret prose|<script/);
    expect(text).toContain("FUTURE_KIND");
    expect(m.breaks[0].note).toBe("A cache miss of a kind this kvdiff version has no name for. Open the session in kvdiff's local UI for details.");
    expect(m.breaks[1].kind).toBe("UNRECOGNISED_KIND");
  });
});

describe("A02: a report with excerpts says it holds raw text", () => {
  const turns = [
    turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
    turn(2, {
      kind: "TOOL_REORDER",
      byteOffset: 10,
      jsonPath: "$.tools[1].name",
      prevSnippet: "C:\\Users\\dana\\secrets key=sk-live-123",
      currSnippet: "host build.corp.example",
      wastedUsd: 0.04,
      wastedTokens: 4_000,
    }),
  ];

  it("marks the model, both formats and the receipt", () => {
    const m = build(session(), turns, true);
    expect(m.redacted).toBe(false);
    expect(m.excerpts).toBe("raw");
    for (const text of [renderMarkdown(m), renderHtml(m)]) {
      expect(text).toMatch(/raw prompt excerpts/i);
      expect(text).toMatch(/not scrubbed/i);
      // No blanket omission promise while raw excerpts are present.
      expect(text).not.toMatch(/Left out:[^.]*file paths, hostnames and keys/);
    }
    expect(renderHtml(m)).not.toContain("<b>Redacted</b>");

    const plain = build(session(), turns, false);
    expect(plain.redacted).toBe(true);
    expect(plain.excerpts).toBe("none");
    expect(renderHtml(plain)).toContain("<b>Redacted</b>");

    const dir = tempDir();
    const receipt = exportShareReport({ session: session(), turns }, {
      format: "md",
      outPath: join(dir, "r.md"),
      force: false,
      includeExcerpts: true,
      version: "9.9.9",
      cwd: dir,
    });
    expect(receipt).toMatchObject({ schemaVersion: 2, redacted: false, excerpts: "raw", excerptsIncluded: true, excerptCount: 1 });
    const clean = exportShareReport({ session: session(), turns }, {
      format: "md",
      outPath: join(dir, "c.md"),
      force: false,
      includeExcerpts: false,
      version: "9.9.9",
      cwd: dir,
    });
    expect(clean).toMatchObject({ schemaVersion: 2, redacted: true, excerpts: "none", excerptCount: 0 });
  });
});

describe("A03: unknown loss is never $0", () => {
  it("shows Price unknown for a loss with no figure, in both formats", () => {
    const s = session({ knownWastedUsd: null, totalWastedUsd: null, unpricedWasteTurnCount: 1, totalWastedTokens: 0 });
    const m = build(s, [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
      turn(2, { kind: "TOOL_REORDER", wastedUsd: null, wastedTokens: undefined }, { costUsd: null, costStatus: "unpriced" }),
    ]);
    expect(m.lost.value).toBe("Price unknown");
    const md = renderMarkdown(m);
    expect(md).toContain("| Lost to misses | **Price unknown** 1 miss without a known price |");
    expect(md).not.toMatch(/Lost to misses \| \*\*\\\$0/);
    const html = renderHtml(m);
    expect(html).toMatch(/Lost to misses<\/span><span class="stat-value">Price unknown/);
  });

  it("says n/a, not $0, when no turn has a loss figure", () => {
    const m = build(session({ knownWastedUsd: null, totalWastedUsd: null, unpricedWasteTurnCount: 0, totalWastedTokens: 0, breakCount: 0 }), [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
    ]);
    expect(m.lost.value).toBe("n/a");
  });

  it("a break or kind row without a token figure reads unknown, not 0 tok", () => {
    const m = build(session(), [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
      turn(2, { kind: "TOOL_REORDER", wastedUsd: 0.04, wastedTokens: undefined }),
    ]);
    expect(m.breaks[0].tokens).toBeNull();
    expect(m.breaks[0].tokensText).toBe("unknown");
    expect(m.kinds[0].tokensText).toBe("unknown");
    const md = renderMarkdown(m);
    expect(md).not.toContain("0 tok");
    expect(md).toContain("| unknown |");
    expect(renderHtml(m)).not.toContain(">0 tok<");
  });
});

describe("A04: generation status and pricing qualifiers reach the share", () => {
  it("qualifies an incomplete generation and keeps it out of the counted breaks", () => {
    const m = build(session(), [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
      turn(2, { kind: "TOOL_REORDER", wastedUsd: 0.04, wastedTokens: 4_000, cacheHitRate: 0.2 }),
      turn(3, { kind: "HISTORY_MUTATED", wastedUsd: 0.5, wastedTokens: 50_000, cacheHitRate: 0.1 }, { generationStatus: "unterminated", costUsd: null, costStatus: "unmeasured" }),
    ]);
    expect(m.incompleteTurns).toEqual([{ turn: 3, status: "Generation unfinished" }]);
    const b = m.breaks.find((x) => x.turn === 3)!;
    expect(b.qualifiers.join(" ")).toMatch(/Generation unfinished/);
    expect(b.qualifiers.join(" ")).toMatch(/not counted/);
    expect(b.costText.startsWith("~")).toBe(true);
    // The kind totals follow the session totals, which leave incomplete generations out.
    expect(m.kinds.map((k) => k.kind)).toEqual(["TOOL_REORDER"]);
    const bar = m.bars.find((x) => x.turn === 3)!;
    expect(bar.state).toBe("partial");
    for (const text of [renderMarkdown(m), renderHtml(m)]) {
      expect(text).toMatch(/Generation unfinished/);
      expect(text).toMatch(/left out of the hit rate, breaks and losses/);
    }
  });

  it("marks costs that rest on assumptions as approximate", () => {
    const m = build(session(), [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
      turn(2, { kind: "TOOL_REORDER", wastedUsd: 0.04, wastedTokens: 4_000 }, { costUncertainReasons: ["CACHE_WRITE_SPLIT_INFERRED"] }),
    ]);
    expect(m.spend.value).toBe("~$1.00");
    expect(m.spend.note).toMatch(/approximate: cache-write 5m\/1h split inferred/);
    expect(m.lost.value).toBe("~$0.0400");
    expect(m.breaks[0].costText).toBe("~$0.0400");
    expect(m.breaks[0].qualifiers).toContain("approximate: cache-write 5m/1h split inferred");
    for (const text of [renderMarkdown(m), renderHtml(m)]) expect(text).toContain("cache-write 5m/1h split inferred");
  });
});

describe("A12/A13: chart states for compactions and unreliable comparisons", () => {
  it("a compaction is neutral, not a hit, even at a 0% hit rate", () => {
    const m = build(session({ compactionCount: 1 }), [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
      turn(2, { kind: "COMPACTED", cacheHitRate: 0, wastedUsd: 0.01, wastedTokens: 100 }),
    ]);
    expect(m.bars[1].state).toBe("compaction");
    const html = renderHtml(m);
    expect(html).toContain('class="compaction"');
    expect(html).toContain("Context compacted");
  });

  it("an unreliable comparison is not a warm-up", () => {
    const m = build(session(), [
      turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 }),
      turn(2, { kind: "FIRST_TURN", cacheHitRate: 0.4, baselineUnreliable: true }),
    ]);
    expect(m.bars[0].state).toBe("warmup");
    expect(m.bars[1].state).toBe("nocompare");
    expect(renderHtml(m)).toMatch(/Turn 2 · No reliable comparison turn · not compared/);
  });
});

describe("A14: every requested excerpt is included", () => {
  it("Markdown keeps excerpts past the 20-row table limit", () => {
    const turns = [turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 })];
    for (let i = 2; i <= 22; i++) {
      turns.push(turn(i, { kind: "TOOL_REORDER", byteOffset: i, prevSnippet: `prev-${i}`, currSnippet: `curr-${i}`, wastedUsd: 0.01, wastedTokens: 10 }));
    }
    const md = renderMarkdown(build(session({ breakCount: 21 }), turns, true));
    expect((md.match(/<details><summary>Turn \d+ excerpt/g) ?? []).length).toBe(21);
    expect(md).toContain("curr-22");
  });
});

describe("A10: a failed write never destroys the previous report", () => {
  const turns = [turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 })];
  const opts = (outPath: string, force: boolean) => ({ format: "md" as const, outPath, force, includeExcerpts: false, version: "9.9.9" });

  it("keeps the old file when a forced overwrite fails, and leaves no temp file", () => {
    const dir = tempDir();
    const out = join(dir, "r.md");
    writeFileSync(out, "previous good report");
    const failing = {
      ...defaultShareExportIo,
      write: (fd: number, data: string) => {
        writeSync(fd, data.slice(0, 5));
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      },
    };
    expect(() => exportShareReport({ session: session(), turns }, { ...opts(out, true), io: failing })).toThrow(/write_failed|no space/);
    expect(readFileSync(out, "utf8")).toBe("previous good report");
    expect(readdirSync(dir)).toEqual(["r.md"]);

    const ok = exportShareReport({ session: session(), turns }, opts(out, true));
    expect(ok.path).toBe(out);
    expect(readFileSync(out, "utf8")).toContain("kvdiff cache report");
  });

  it("a failed first write leaves nothing behind, so a plain retry works", () => {
    const dir = tempDir();
    const out = join(dir, "new.md");
    const failing = {
      ...defaultShareExportIo,
      createExclusive: () => {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      },
    };
    expect(() => exportShareReport({ session: session(), turns }, { ...opts(out, false), io: failing })).toThrow();
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    exportShareReport({ session: session(), turns }, opts(out, false));
    expect(existsSync(out)).toBe(true);
    // Exclusive creation still holds without --force.
    expect(() => exportShareReport({ session: session(), turns }, opts(out, false))).toThrow(/already exists/);
    expect(readdirSync(dir)).toEqual(["new.md"]);
  });
});

describe("A02: the CLI says plainly when a report holds raw excerpts", () => {
  it("prints NOT fully redacted and a warning, and the help says excerpts are not scrubbed", async () => {
    const { KvStore } = await import("../src/store.js");
    const { main } = await import("../src/cli.js");
    const { vi } = await import("vitest");
    const dir = tempDir();
    const dbPath = join(dir, "kv.db");
    const store = new KvStore(dbPath);
    try {
      store.createSession({ id: "s-raw", label: "x", healed: false });
      const base = turn(1, { kind: "FIRST_TURN", cacheHitRate: 0 });
      const { id: _id, ...rest } = base;
      store.recordTurn({ ...rest, sessionId: "s-raw", rawRequestBody: "{}" });
      const brk = turn(2, { kind: "TOOL_REORDER", byteOffset: 3, jsonPath: "$.tools[0]", prevSnippet: "old", currSnippet: "new", wastedTokens: 5 });
      const { id: _id2, ...rest2 } = brk;
      store.recordTurn({ ...rest2, sessionId: "s-raw", rawRequestBody: "{}" });
    } finally {
      store.close();
    }
    const run = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
      vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
      process.exitCode = undefined;
      await main(argv, {}, {});
      vi.restoreAllMocks();
      const code = Number(process.exitCode ?? 0);
      process.exitCode = undefined;
      return { stdout: out.join("\n"), stderr: err.join("\n"), code };
    };
    const out = join(dir, "r.html");
    const file = await run(["report", "s-raw", "--format", "html", "--include-excerpts", "--out", out, "--db", dbPath]);
    expect(file.code).toBe(0);
    expect(file.stdout).toContain("NOT fully redacted");
    expect(file.stdout).not.toContain("(redacted)");
    expect(file.stderr).toMatch(/raw prompt excerpts.*not scrubbed/);

    const md = await run(["report", "s-raw", "--format", "md", "--include-excerpts", "--db", dbPath]);
    expect(md.stdout).toMatch(/raw prompt excerpts/);
    expect(md.stderr).toMatch(/Warning: this report contains raw prompt excerpts/);

    const json = await run(["report", "s-raw", "--format", "md", "--include-excerpts", "--json", "--out", join(dir, "j.md"), "--db", dbPath]);
    expect(JSON.parse(json.stdout)).toMatchObject({ schemaVersion: 2, redacted: false, excerpts: "raw", excerptCount: 1 });

    const help = await run(["--help"]);
    expect(help.stdout).toMatch(/--include-excerpts[\s\S]*NOT scrubbed/);
  });
});
