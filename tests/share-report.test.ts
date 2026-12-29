import { describe, it, expect, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { buildSessionReport, main } from "../src/cli.js";
import { seedDemoSession } from "../src/demo/fixture.js";
import {
  buildShareModel,
  redactJsonPath,
  renderHtml,
  renderMarkdown,
  ShareReportError,
} from "../src/report/share.js";
import type { CacheBreakKind, CacheDiagnosis, TurnRecord } from "../src/types.js";

// Every field a shared report must never carry gets its own marker.
const M = {
  prompt: "PRIVMARK_PROMPT_7a1",
  response: "PRIVMARK_RESPONSE_2b9",
  toolDescription: "PRIVMARK_TOOL_DESC_db4",
  toolArgument: "PRIVMARK_TOOL_ARG_ce8",
  prevSnip: "PRIVMARK_PREVSNIP_c40",
  currSnip: "PRIVMARK_CURRSNIP_d55",
  command: "PRIVMARK_COMMAND_e12",
  label: "PRIVMARK_LABEL_f07",
  quotedKey: "PRIVMARK quoted key 9q",
  dottedKey: "PRIVMARK_DOTTEDKEY_k3",
  knownSummary: "PRIVMARK_KNOWNSUMMARY_s8",
  summaryKey: "PRIVMARK summary key x1",
  summaryUrl: "PRIVMARK-host.example.internal",
  healKey: "PRIVMARK_HEALKEY_h4",
  endpointHost: "PRIVMARK_ENDPOINT_n6",
  dbDir: "PRIVMARK_DBDIR",
};

const BASE_TS = Date.UTC(2026, 11, 18, 9, 0, 0);

function diag(kind: CacheBreakKind | string, extra: Partial<CacheDiagnosis> = {}): CacheDiagnosis {
  return {
    kind: kind as CacheBreakKind,
    byteOffset: null,
    jsonPath: null,
    prevSnippet: "",
    currSnippet: "",
    summary: `${M.knownSummary} ${kind}`,
    wastedUsd: 0,
    cacheHitRate: 0.9,
    ...extra,
  };
}

function turn(sessionId: string, turnIndex: number, d: CacheDiagnosis, extra: Partial<TurnRecord> = {}): Omit<TurnRecord, "id"> {
  return {
    sessionId,
    turnIndex,
    timestampMs: BASE_TS + turnIndex * 60_000 * 7,
    provider: "anthropic",
    endpoint: `/v1/messages?via=${M.endpointHost}`,
    model: "claude-sonnet-5-5",
    statusCode: 200,
    latencyMs: 900,
    healed: false,
    healChanges: [],
    usage: { inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 },
    costUsd: null,
    diagnosis: d,
    rawRequestBody: JSON.stringify({
      model: "claude-sonnet-5-5",
      tools: [{ name: "lookup", description: M.toolDescription, input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: M.prompt },
        { role: "assistant", content: [{ type: "tool_use", id: "1", name: "lookup", input: { query: M.toolArgument } }] },
      ],
      note: M.response,
    }),
    ...extra,
  };
}

/** A session whose every redaction-sensitive field holds a marker. */
function seedSensitive(dbPath: string, opts: { storeBody?: boolean; model?: string } = {}): string {
  const sid = "s-share";
  const store = new KvStore(dbPath);
  try {
    store.createSession({ id: sid, label: M.label, command: `claude -p ${M.command}`, healed: true });
    const rec = (t: Omit<TurnRecord, "id">) => store.recordTurn(t, undefined, { storeBody: opts.storeBody });
    const model = opts.model ?? "claude-sonnet-5-5";
    rec(turn(sid, 1, diag("FIRST_TURN", { cacheHitRate: 0 }), { model }));
    rec(
      turn(sid, 2, diag("NONE"), {
        model,
        healed: true,
        healChanges: [`injected stable prompt_cache_key (${M.healKey})`, "reordered 15 tool definitions by name"],
      })
    );
    rec(
      turn(
        sid,
        3,
        diag("TOOL_REORDER", {
          byteOffset: 4821,
          jsonPath: "$.tools[9].name",
          prevSnippet: `"name":"a" ${M.prevSnip}`,
          currSnippet: `"name":"b" ${M.currSnip}`,
          wastedUsd: 0.0412,
          wastedTokens: 41_200,
          cacheHitRate: 0.1,
        }),
        { model, usage: { inputTokens: 9000, cacheReadTokens: 1000, cacheWriteTokens: 0, outputTokens: 50, totalPromptTokens: 10_000 } }
      )
    );
    rec(
      turn(
        sid,
        4,
        diag("HISTORY_MUTATED", {
          byteOffset: 9000,
          jsonPath: `$.metadata[${JSON.stringify(M.quotedKey)}].tools[2].input_schema.properties.${M.dottedKey}.type`,
          prevSnippet: `${M.prevSnip}-2`,
          currSnippet: `${M.currSnip}-2`,
          wastedUsd: 0.01,
          wastedTokens: 5000,
          cacheHitRate: 0.5,
        }),
        { model }
      )
    );
    rec(
      turn(
        sid,
        5,
        diag("FUTURE_KIND", {
          byteOffset: 120,
          jsonPath: "$.messages[1]",
          summary: `Conversation compacted at $.messages[1][${JSON.stringify(M.summaryKey)}] via https://${M.summaryUrl}/x "${M.prompt}".`,
          prevSnippet: `${M.prevSnip}-3`,
          currSnippet: `${M.currSnip}-3`,
          wastedUsd: 0.002,
          wastedTokens: 800,
          cacheHitRate: 0.2,
        }),
        { model }
      )
    );
  } finally {
    store.close();
  }
  return sid;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

function tempDir(prefix = "kvdiff-share-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tempDb(): string {
  return join(tempDir(`kvdiff-${M.dbDir}-`), "kvdiff.db");
}

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  process.exitCode = undefined;
  await main(argv, {}, {});
  const exitCode = Number(process.exitCode ?? 0);
  vi.restoreAllMocks();
  process.exitCode = undefined;
  return { stdout: out.join("\n"), stderr: err.join("\n"), exitCode };
}

function expectNoMarkers(text: string, dbPath: string): void {
  expect(text).not.toMatch(/PRIVMARK/);
  expect(text).not.toContain(dbPath);
  expect(text).not.toContain(tmpdir());
  expect(text.toLowerCase()).not.toMatch(/x-api-key|authorization|bearer /);
}

describe("redactJsonPath", () => {
  it("keeps indexes and known schema keys, replaces other keys with […]", () => {
    expect(redactJsonPath("$.tools[9].name")).toBe("$.tools[9].name");
    expect(redactJsonPath("$.system[0].text")).toBe("$.system[0].text");
    expect(redactJsonPath('$.messages[3]["content"][0]')).toBe("$.messages[3].content[0]");
    expect(redactJsonPath('$.metadata["my secret key"].user_id')).toBe("$.metadata[…][…]");
    expect(redactJsonPath("$.tools[2].input_schema.properties.apiToken.type")).toBe(
      "$.tools[2].input_schema.properties[…].type"
    );
    expect(redactJsonPath("$")).toBe("$");
    expect(redactJsonPath(null)).toBeNull();
    expect(redactJsonPath("not a path")).toBe("$[…]");
    expect(redactJsonPath('$.tools[1]["unterminated')).toBe("$.tools[1][…]");
  });
});

describe("kvdiff report --format md|html (shareable, redacted)", () => {
  it("leaves out every redaction-sensitive field by default, in both formats", async () => {
    const dbPath = tempDb();
    seedSensitive(dbPath);
    const md = await runCli(["report", "s-share", "--format", "md", "--db", dbPath]);
    expect(md.exitCode).toBe(0);
    expectNoMarkers(md.stdout, dbPath);

    const out = join(tempDir(), "r.html");
    const html = await runCli(["report", "s-share", "--format", "html", "--out", out, "--db", dbPath]);
    expect(html.exitCode).toBe(0);
    expect(html.stdout).toContain(out);
    const page = readFileSync(out, "utf8");
    expectNoMarkers(page, dbPath);

    for (const text of [md.stdout, page]) {
      // What a shared report does carry.
      expect(text).toContain("anthropic");
      expect(text).toContain("claude-sonnet-5-5");
      expect(text).toContain("$.tools[9].name");
      expect(text).toContain("$.metadata[…].tools[2].input_schema.properties[…].type");
      expect(text).toContain("Tool order changed");
      expect(text).toContain("History rewritten");
      expect(text).toContain("4,821");
      expect(text).toContain("41,200");
      expect(text).toContain("$0.0412");
      expect(text).toContain("2026-12-18");
      expect(text).toContain("28 min");
      expect(text).toContain("reordered 15 tool definitions by name");
      expect(text).toContain("injected stable prompt_cache_key");
      expect(text).toMatch(/Made with .*kvdiff.* by CydeWork Labs/);
      expect(text).toContain("github.com/flipcyde101/kvdiff");
      expect(text).toMatch(/Prices as of \d{4}-\d{2}-\d{2}/);
      expect(text).toMatch(/kvdiff v?\d+\.\d+\.\d+/);
      expect(text).toMatch(/Redacted/);
      // No time of day: the date is given to the day only.
      expect(text).not.toMatch(/\d{2}:\d{2}:\d{2}/);
    }
  });

  it("renders an unknown diagnosis kind with its raw name and a generic note, never its summary", async () => {
    const dbPath = tempDb();
    seedSensitive(dbPath);
    const { stdout } = await runCli(["report", "s-share", "--format", "md", "--db", dbPath]);
    expect(stdout).toContain("FUTURE_KIND");
    expect(stdout).toContain("has no name for");
    expect(stdout).not.toContain("Conversation compacted at");
    expectNoMarkers(stdout, dbPath);

    const store = new KvStore(dbPath);
    try {
      const report = buildSessionReport(store, "s-share")!;
      const html = renderHtml(buildShareModel(report, { includeExcerpts: false, version: "9.9.9" }));
      expect(html).toContain("FUTURE_KIND");
      expect(html).toContain("has no name for");
      expect(html).not.toContain("Conversation compacted at");
    } finally {
      store.close();
    }
  });

  it("--include-excerpts adds the before/after snippets but nothing else", async () => {
    const dbPath = tempDb();
    seedSensitive(dbPath);
    const { stdout, exitCode } = await runCli(["report", "s-share", "--format", "md", "--include-excerpts", "--db", dbPath]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain(M.prevSnip);
    expect(stdout).toContain(M.currSnip);
    const withoutSnippets = stdout.split(M.prevSnip).join("").split(M.currSnip).join("");
    expectNoMarkers(withoutSnippets, dbPath);
    expect(stdout).toMatch(/excerpts/i);

    const out = join(tempDir(), "x.html");
    await runCli(["report", "s-share", "--format", "html", "--include-excerpts", "--out", out, "--db", dbPath]);
    const page = readFileSync(out, "utf8");
    expect(page).toContain(M.prevSnip);
    expect(page).toContain(M.currSnip);
  });

  it("refuses --include-excerpts for turns recorded in privacy mode", async () => {
    const dbPath = tempDb();
    seedSensitive(dbPath, { storeBody: false });
    const plain = await runCli(["report", "s-share", "--format", "md", "--include-excerpts", "--db", dbPath]);
    expect(plain.exitCode).toBe(1);
    expect(plain.stderr).toMatch(/excerpts_unavailable/);
    expect(plain.stdout).toBe("");

    const json = await runCli(["report", "s-share", "--format", "md", "--include-excerpts", "--json", "--db", dbPath]);
    expect(json.exitCode).toBe(1);
    const parsed = JSON.parse(json.stdout) as { error: { code: string; turns: number[] } };
    expect(parsed.error.code).toBe("excerpts_unavailable");
    expect(parsed.error.turns).toEqual([3, 4, 5]);

    // Without the opt-in the privacy session still renders.
    const ok = await runCli(["report", "s-share", "--format", "md", "--db", dbPath]);
    expect(ok.exitCode).toBe(0);
    expectNoMarkers(ok.stdout, dbPath);
  });

  it("says price unknown for an unpriced model, never $0", async () => {
    const dbPath = tempDb();
    seedSensitive(dbPath, { model: "mystery-model-x" });
    const { stdout } = await runCli(["report", "s-share", "--format", "md", "--db", dbPath]);
    expect(stdout).toMatch(/price unknown/i);
    expect(stdout).not.toMatch(/\$0\.0412/);
    const out = join(tempDir(), "u.html");
    await runCli(["report", "s-share", "--format", "html", "--out", out, "--db", dbPath]);
    const page = readFileSync(out, "utf8");
    expect(page).toMatch(/price unknown/i);
  });

  it("a model name that is not a recognised public name never reaches the report", async () => {
    const dbPath = tempDb();
    seedSensitive(dbPath, { model: 'gpt-x<script>alert("x")</script>&|`*' });
    const out = join(tempDir(), "e.html");
    const res = await runCli(["report", "s-share", "--format", "html", "--out", out, "--db", dbPath]);
    expect(res.exitCode).toBe(0);
    const page = readFileSync(out, "utf8");
    expect(page).not.toMatch(/<script|alert/i);
    expect(page).toContain("unlisted model");
  });

  it("escapes every string: a <script> in an opted-in excerpt stays text", async () => {
    const dbPath = tempDb();
    const store = new KvStore(dbPath);
    try {
      store.createSession({ id: "s-esc", label: "x", healed: false });
      store.recordTurn(turn("s-esc", 1, diag("FIRST_TURN", { cacheHitRate: 0 })));
      store.recordTurn(
        turn("s-esc", 2, diag("TOOL_REORDER", {
          byteOffset: 1,
          jsonPath: "$.tools[0]",
          prevSnippet: 'a<script>alert("x")</script>&|`*',
          currSnippet: "b",
          wastedTokens: 10,
        }))
      );
    } finally {
      store.close();
    }
    const out = join(tempDir(), "e.html");
    const res = await runCli(["report", "s-esc", "--format", "html", "--include-excerpts", "--out", out, "--db", dbPath]);
    expect(res.exitCode).toBe(0);
    const page = readFileSync(out, "utf8");
    expect(page).not.toMatch(/<script/i);
    expect(page).toContain("a&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;");

    const md = await runCli(["report", "s-esc", "--format", "md", "--include-excerpts", "--db", dbPath]);
    // Markdown keeps excerpts in a fenced code block, which GitHub shows as text.
    expect(md.stdout).toMatch(/```+text\na<script>/);
  });

  it("writes a self-contained HTML page with no external requests", async () => {
    const dbPath = tempDb();
    seedSensitive(dbPath);
    const out = join(tempDir(), "s.html");
    await runCli(["report", "s-share", "--format", "html", "--out", out, "--db", dbPath]);
    const page = readFileSync(out, "utf8");
    expect(page.startsWith("<!doctype html>")).toBe(true);
    expect(page).not.toMatch(/<script|<link|@import|@font-face|url\(|\ssrc=/i);
    expect(page).toContain("Content-Security-Policy");
    expect(page).toContain("<svg");
    expect(page).toContain("#ff4b30");
    expect(page).toContain("@media print");
    expect(page).toContain('name="viewport"');
    // Every http(s) URL is the backlink, as a link target only.
    const urls = page.match(/https?:\/\/[^"'\s<)]+/g) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) expect(u).toMatch(/^https:\/\/(github\.com\/flipcyde101\/kvdiff|www\.w3\.org\/2000\/svg)/);
  });

  it("refuses to overwrite an existing file unless --force", async () => {
    const dbPath = tempDb();
    seedSensitive(dbPath);
    const out = join(tempDir(), "keep.html");
    writeFileSync(out, "precious");
    const res = await runCli(["report", "s-share", "--format", "html", "--out", out, "--db", dbPath]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/output_exists/);
    expect(res.stderr).toMatch(/--force/);
    expect(readFileSync(out, "utf8")).toBe("precious");

    const json = await runCli(["report", "s-share", "--format", "md", "--out", out, "--json", "--db", dbPath]);
    expect(json.exitCode).toBe(1);
    expect((JSON.parse(json.stdout) as { error: { code: string } }).error.code).toBe("output_exists");
    expect(readFileSync(out, "utf8")).toBe("precious");

    const forced = await runCli(["report", "s-share", "--format", "html", "--out", out, "--force", "--db", dbPath]);
    expect(forced.exitCode).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("<!doctype html>");
  });

  it("--json with a share format prints a receipt; a missing session is a coded error", async () => {
    const dbPath = tempDb();
    seedSensitive(dbPath);
    const out = join(tempDir(), "r.md");
    const res = await runCli(["report", "s-share", "--format", "md", "--out", out, "--json", "--db", dbPath]);
    expect(res.exitCode).toBe(0);
    const receipt = JSON.parse(res.stdout) as Record<string, unknown>;
    expect(receipt).toMatchObject({
      schemaVersion: 2,
      format: "md",
      sessionId: "s-share",
      path: out,
      redacted: true,
      excerpts: "none",
      excerptsIncluded: false,
      excerptCount: 0,
    });
    expect(receipt.bytes).toBe(readFileSync(out).byteLength);

    const missing = await runCli(["report", "nope", "--format", "html", "--json", "--db", dbPath]);
    expect(missing.exitCode).toBe(1);
    expect((JSON.parse(missing.stdout) as { error: { code: string } }).error.code).toBe("session_not_found");
  });

  it("validates the new flags", async () => {
    const { parseArgs } = await import("../src/cli.js");
    expect(parseArgs(["report", "--format", "md"])).toMatchObject({ mode: "report", reportFormat: "md" });
    expect(parseArgs(["report", "--format", "json"])).toMatchObject({ mode: "report", json: true });
    expect(() => parseArgs(["report", "--format", "pdf"])).toThrow(/--format/);
    expect(() => parseArgs(["report", "--out", "x.md"])).toThrow(/--format md\|html/);
    expect(() => parseArgs(["report", "--include-excerpts"])).toThrow(/--format md\|html/);
    expect(() => parseArgs(["sessions", "--format", "md"])).toThrow(/report/);
    expect(() => parseArgs(["sessions", "--force"])).toThrow(/report/);
  });

  it("keeps the default text report and --json schema v2 unchanged", async () => {
    const dbPath = tempDb();
    seedSensitive(dbPath);
    const json = await runCli(["report", "s-share", "--json", "--db", dbPath]);
    expect((JSON.parse(json.stdout) as { schemaVersion: number }).schemaVersion).toBe(2);
    const text = await runCli(["report", "s-share", "--db", dbPath]);
    expect(text.stdout).toMatch(/^\[kvdiff\] Session s-share/);
  });
});

describe("built CLI", () => {
  it("writes HTML to ./kvdiff-report-<session>.html by default and prints the path", async () => {
    const { spawnSync } = await import("node:child_process");
    const { resolve } = await import("node:path");
    const dbPath = tempDb();
    seedSensitive(dbPath);
    const cwd = tempDir();
    const cli = resolve(process.cwd(), "dist", "cli.js");
    const res = spawnSync(process.execPath, [cli, "report", "s-share", "--format", "html", "--db", dbPath], { cwd, encoding: "utf8" });
    expect(res.status).toBe(0);
    const file = join(cwd, "kvdiff-report-s-share.html");
    expect(res.stdout).toContain(file);
    expectNoMarkers(readFileSync(file, "utf8"), dbPath);

    const again = spawnSync(process.execPath, [cli, "report", "s-share", "--format", "html", "--json", "--db", dbPath], { cwd, encoding: "utf8" });
    expect(again.status).toBe(1);
    expect((JSON.parse(again.stdout) as { error: { code: string } }).error.code).toBe("output_exists");
  });
});

describe("share report renderers", () => {
  it("default HTML file name comes from the session id, made filesystem-safe", async () => {
    const { defaultShareFileName } = await import("../src/report/share.js");
    expect(defaultShareFileName("run-1a2b", "html")).toBe("kvdiff-report-run-1a2b.html");
    expect(defaultShareFileName("../a b/c:d", "md")).toBe("kvdiff-report-.._a_b_c_d.md");
  });

  it("keeps the demo session's Markdown under about 60 lines", () => {
    const store = new KvStore(":memory:");
    try {
      const sid = seedDemoSession(store);
      const report = buildSessionReport(store, sid)!;
      const md = renderMarkdown(buildShareModel(report, { includeExcerpts: false, version: "0.0.0" }));
      expect(md.split("\n").length).toBeLessThanOrEqual(60);
      expect(md).toContain("| Turn |");
    } finally {
      store.close();
    }
  });

  it("throws a coded error object for privacy excerpts", () => {
    const dir = tempDir();
    const dbPath = join(dir, "p.db");
    seedSensitive(dbPath, { storeBody: false });
    const store = new KvStore(dbPath);
    try {
      const report = buildSessionReport(store, "s-share")!;
      expect(() => buildShareModel(report, { includeExcerpts: true, version: "0.0.0" })).toThrow(ShareReportError);
      expect(existsSync(dbPath)).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("share report and context compaction", () => {
  it("counts COMPACTED apart from cache breaks in Markdown and HTML", () => {
    const dbPath = tempDb();
    const sid = "s-compact";
    const store = new KvStore(dbPath);
    try {
      store.createSession({ id: sid, label: "t", command: "claude", healed: false });
      store.recordTurn(turn(sid, 1, diag("FIRST_TURN", { cacheHitRate: 0 })));
      store.recordTurn(turn(sid, 2, diag("NONE")));
      store.recordTurn(turn(sid, 3, diag("COMPACTED", { cacheHitRate: 0.6, wastedTokens: 800 })));
      const report = buildSessionReport(store, sid)!;
      const m = buildShareModel(report, { includeExcerpts: false, version: "9.9.9" });
      expect(m.breakCount).toBe(0);
      expect(m.compactionCount).toBe(1);
      const md = renderMarkdown(m);
      expect(md).toContain("| Context compactions | 1");
      expect(md).not.toMatch(/\| 3 \| Context compacted/);
      expect(renderHtml(m)).toContain("1 context compaction, expected");
    } finally {
      store.close();
    }
  });
});
