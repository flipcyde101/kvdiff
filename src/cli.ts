import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { KvStore } from "./store.js";
import { createProxyServer } from "./proxy/server.js";
import { seedDemoSession } from "./demo/fixture.js";
import { runWrappedCommand } from "./launcher/spawn.js";
import { formatExitSummary, formatTurnLine } from "./launcher/hud.js";
import { auditLocalLogs, formatLogAuditReport } from "./audit/logs.js";
import type { SessionSummary, TurnSummary } from "./types.js";
// Single source of truth: tsup inlines package.json's version into dist/cli.js at build time,
// and vitest resolves the same file when tests import src/cli.ts.
import packageJson from "../package.json" with { type: "json" };

export const KVDIFF_VERSION: string = packageJson.version;

export interface ParsedArgs {
  mode: "help" | "version" | "demo" | "serve" | "ui" | "wrap" | "sessions" | "report" | "prune" | "audit-logs";
  port: number;
  portProvided: boolean;
  host: string;
  heal: boolean;
  healCacheKey: boolean;
  healTimestamps: boolean;
  noStoreBody: boolean;
  json: boolean;
  failOnBreak: boolean;
  minHitRate?: number;
  sessionId?: string;
  olderThanMs?: number;
  bodiesOnly: boolean;
  keepRecentBodies: number;
  claudeDir?: string;
  codexDir?: string;
  auditPath?: string;
  minPromptTokens?: number;
  dbPath: string;
  upstreamAnthropic?: string;
  upstreamOpenAi?: string;
  upstreamOpenAiIsClientBase?: boolean;
  upstreamGemini?: string;
  upstreamLocal?: string;
  wrappedCommand: string[];
}

const DEFAULT_DB = join(homedir(), ".kvdiff", "kvdiff.db");

export function parseDurationMs(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i.exec(raw.trim());
  if (!m) {
    throw new Error(`Invalid duration "${raw}": expected e.g. 14d, 24h, 30m, or 60s`);
  }
  const value = Number(m[1]);
  const unit = m[2].toLowerCase();
  const mult =
    unit === "ms"
      ? 1
      : unit === "s"
        ? 1_000
        : unit === "m"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : 86_400_000;
  return Math.round(value * mult);
}

function printHelp(): void {
  console.log(`kvdiff v${KVDIFF_VERSION} - Local prompt-cache byte-diff proxy & prefix healer

Usage:
  kvdiff -- <command...>          Wrap an agent CLI (claude, codex, gemini, opencode)
  kvdiff serve [options]          Run standalone local proxy + waterfall UI
  kvdiff ui [options]             Open waterfall UI for existing ~/.kvdiff/kvdiff.db
  kvdiff sessions [--json]        List recorded sessions from SQLite DB
  kvdiff report [id] [--json]     Print session cache report (defaults to latest session)
  kvdiff prune [options]          Prune old sessions or stored request bodies + VACUUM
  kvdiff audit-logs [options]     Audit local Claude Code & Codex JSONL logs offline
  kvdiff --demo [options]         Launch pre-baked 16-turn Claude+MCP & Antigravity/Gemini demo

Options:
  --port <n>                      Local port (default: 4318)
  --host <addr>                   Bind host (default: 127.0.0.1)
  --heal                          Opt-in deterministic tool/schema canonicalizer
  --heal-cache-key                Opt-in: inject stable prompt_cache_key on OpenAI requests
  --heal-timestamps               Opt-in: pin volatile ISO/clock timestamps in system prompts
  --no-store-body                 Do not persist raw request bodies in SQLite (in-memory diffing)
  --fail-on-break                 Wrap mode CI gate: exit 2 if any cache break occurs
  --min-hit-rate <pct>            Wrap mode CI gate: exit 2 if weighted hit rate < pct (0-100)
  --json                          Machine-readable JSON output (sessions, report, prune, audit-logs)
  --older-than <dur>              For prune: delete sessions older than duration (e.g. 14d, 24h)
  --bodies-only                   For prune: keep metadata/metrics, clear stored raw bodies
  --keep <n>                      For prune --bodies-only: keep latest N bodies/session (default: 2)
  --claude-dir <dir>              For audit-logs: override Claude Code projects directory
  --codex-dir <dir>               For audit-logs: override Codex sessions directory
  --path <file|dir>               For audit-logs: scan a specific JSONL file or directory
  --min-prompt <n>                For audit-logs: minimum prompt size for loss detection (default: 10000)
  --db <path>                     SQLite DB path (default: ~/.kvdiff/kvdiff.db)
  --upstream-anthropic <url>      Override Anthropic API base URL
  --upstream-openai <url>         Override OpenAI API base URL
  --upstream-gemini <url>         Override Google Gemini / Antigravity API base URL
  --upstream-local <url>          Route OpenAI-compatible traffic to local llama.cpp/vLLM
  -v, --version                   Show version
  -h, --help                      Show this help`);
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ParsedArgs {
  const sepIdx = argv.indexOf("--");
  const kvArgs = sepIdx >= 0 ? argv.slice(0, sepIdx) : argv;
  const wrappedCommand = sepIdx >= 0 ? argv.slice(sepIdx + 1) : [];

  const parsed: ParsedArgs = {
    mode: wrappedCommand.length > 0 ? "wrap" : "help",
    port: 4318,
    portProvided: false,
    host: "127.0.0.1",
    heal: false,
    healCacheKey: false,
    healTimestamps: false,
    noStoreBody: false,
    json: false,
    failOnBreak: false,
    bodiesOnly: false,
    keepRecentBodies: 2,
    dbPath: DEFAULT_DB,
    wrappedCommand,
  };

  const requireValue = (flag: string, nextIdx: number): string => {
    if (nextIdx >= kvArgs.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return kvArgs[nextIdx];
  };

  for (let i = 0; i < kvArgs.length; i++) {
    const arg = kvArgs[i];
    if (arg === "-h" || arg === "--help") {
      parsed.mode = "help";
      return parsed;
    } else if (arg === "-v" || arg === "--version") {
      parsed.mode = "version";
      return parsed;
    } else if (arg === "--demo") {
      parsed.mode = "demo";
    } else if (arg === "serve") {
      parsed.mode = "serve";
    } else if (arg === "ui") {
      parsed.mode = "ui";
    } else if (arg === "sessions") {
      parsed.mode = "sessions";
    } else if (arg === "report") {
      parsed.mode = "report";
      if (i + 1 < kvArgs.length && !kvArgs[i + 1].startsWith("-")) {
        parsed.sessionId = kvArgs[++i];
      }
    } else if (arg === "prune") {
      parsed.mode = "prune";
    } else if (arg === "audit-logs") {
      parsed.mode = "audit-logs";
    } else if (arg === "--heal") {
      parsed.heal = true;
    } else if (arg === "--heal-cache-key") {
      parsed.healCacheKey = true;
    } else if (arg === "--heal-timestamps") {
      parsed.healTimestamps = true;
    } else if (arg === "--no-store-body") {
      parsed.noStoreBody = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--fail-on-break") {
      parsed.failOnBreak = true;
    } else if (arg === "--min-hit-rate") {
      const raw = requireValue("--min-hit-rate", ++i);
      const pct = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(pct) || pct < 0 || pct > 100) {
        throw new Error(`Invalid --min-hit-rate "${raw}": expected a number between 0 and 100`);
      }
      parsed.minHitRate = pct;
    } else if (arg === "--older-than") {
      parsed.olderThanMs = parseDurationMs(requireValue("--older-than", ++i));
    } else if (arg === "--bodies-only") {
      parsed.bodiesOnly = true;
    } else if (arg === "--keep") {
      const raw = requireValue("--keep", ++i);
      const keep = Number(raw);
      if (raw.trim() === "" || !Number.isInteger(keep) || keep < 0) {
        throw new Error(`Invalid --keep "${raw}": expected a non-negative integer`);
      }
      parsed.keepRecentBodies = keep;
    } else if (arg === "--claude-dir") {
      parsed.claudeDir = requireValue("--claude-dir", ++i);
    } else if (arg === "--codex-dir") {
      parsed.codexDir = requireValue("--codex-dir", ++i);
    } else if (arg === "--path") {
      parsed.auditPath = requireValue("--path", ++i);
    } else if (arg === "--min-prompt") {
      const raw = requireValue("--min-prompt", ++i);
      const minPrompt = Number(raw);
      if (raw.trim() === "" || !Number.isInteger(minPrompt) || minPrompt < 0) {
        throw new Error(`Invalid --min-prompt "${raw}": expected a non-negative integer`);
      }
      parsed.minPromptTokens = minPrompt;
    } else if (arg === "--port") {
      const raw = requireValue("--port", ++i);
      const port = Number(raw);
      if (raw.trim() === "" || !Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid --port "${raw}": expected an integer between 0 and 65535`);
      }
      parsed.port = port;
      parsed.portProvided = true;
    } else if (arg === "--host") {
      parsed.host = requireValue("--host", ++i);
    } else if (arg === "--db") {
      parsed.dbPath = requireValue("--db", ++i);
    } else if (arg === "--upstream-anthropic") {
      parsed.upstreamAnthropic = requireValue("--upstream-anthropic", ++i);
    } else if (arg === "--upstream-openai") {
      parsed.upstreamOpenAi = requireValue("--upstream-openai", ++i);
    } else if (arg === "--upstream-gemini") {
      parsed.upstreamGemini = requireValue("--upstream-gemini", ++i);
    } else if (arg === "--upstream-local") {
      parsed.upstreamLocal = requireValue("--upstream-local", ++i);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}. Run "kvdiff --help" for usage.`);
    }
  }

  // Capture the child's current destinations before buildProxyEnv redirects it to
  // localhost. Explicit upstream flags retain priority; standalone serve/ui
  // keep their existing defaults.
  if (parsed.mode === "wrap") {
    if (parsed.upstreamOpenAi === undefined) {
      const inheritedOpenAi = env.OPENAI_BASE_URL || env.OPENAI_API_BASE;
      if (inheritedOpenAi) {
        parsed.upstreamOpenAi = inheritedOpenAi;
        parsed.upstreamOpenAiIsClientBase = true;
      }
    }
    parsed.upstreamAnthropic ??= env.ANTHROPIC_BASE_URL || undefined;
    parsed.upstreamGemini ??= env.GOOGLE_GEMINI_BASE_URL || env.GEMINI_API_BASE_URL || undefined;
  }

  return parsed;
}

export interface SessionReportPayload {
  schemaVersion: 1;
  session: SessionSummary;
  breaksByKind: Record<string, { count: number; wastedUsd: number; wastedTokens: number }>;
  turns: TurnSummary[];
}

export function buildSessionReport(store: KvStore, sessionId?: string): SessionReportPayload | null {
  const sessions = store.listSessions();
  const target = sessionId ? sessions.find((s) => s.id === sessionId) : sessions[0];
  if (!target) return null;

  const turns = store.getSessionTurnSummaries(target.id);
  const breaksByKind: Record<string, { count: number; wastedUsd: number; wastedTokens: number }> = {};
  for (const t of turns) {
    const k = t.diagnosis.kind;
    if (k === "NONE" || k === "FIRST_TURN" || k === "USAGE_UNAVAILABLE") continue;
    const entry = breaksByKind[k] ?? { count: 0, wastedUsd: 0, wastedTokens: 0 };
    entry.count += 1;
    entry.wastedUsd += t.diagnosis.wastedUsd;
    entry.wastedTokens += t.diagnosis.wastedTokens ?? 0;
    breaksByKind[k] = entry;
  }

  return {
    schemaVersion: 1,
    session: target,
    breaksByKind,
    turns,
  };
}

export function evaluateCiGates(
  summary: SessionSummary | null,
  opts: { failOnBreak: boolean; minHitRate?: number }
): { passed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!summary) return { passed: true, reasons };

  if (opts.failOnBreak && summary.breakCount > 0) {
    reasons.push(`cache breaks detected (${summary.breakCount} > 0)`);
  }
  if (opts.minHitRate !== undefined && summary.turnCount > 1) {
    const hitPct = (summary.weightedCacheHitRate ?? summary.avgCacheHitRate) * 100;
    if (hitPct < opts.minHitRate) {
      reasons.push(`weighted cache hit rate ${hitPct.toFixed(1)}% is below --min-hit-rate ${opts.minHitRate}%`);
    }
  }
  return { passed: reasons.length === 0, reasons };
}

export async function main(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const args = parseArgs(argv, env);
  if (args.mode === "help") {
    printHelp();
    return;
  }

  if (args.mode === "version") {
    console.log(`kvdiff v${KVDIFF_VERSION}`);
    return;
  }

  if (args.mode === "audit-logs") {
    const report = auditLocalLogs({
      claudeDir: args.claudeDir,
      codexDir: args.codexDir,
      path: args.auditPath,
      minPromptTokens: args.minPromptTokens,
    });
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatLogAuditReport(report));
    }
    return;
  }

  if (args.mode === "demo") {
    const store = new KvStore(":memory:");
    try {
      seedDemoSession(store);
      const proxy = await createProxyServer({
        store,
        port: args.port,
        host: args.host,
        heal: args.heal,
        defaultSessionId: "demo-claude-mcp",
      });
      try {
        console.log(`[kvdiff] Demo mode ready -> ${proxy.url}`);
        console.log(`[kvdiff] Seeded 16-turn Claude Code + MCP session (Turn 14 cache bust + Turn 15 --heal) & Antigravity/Gemini session.`);
        console.log(`[kvdiff] Press Ctrl+C to stop.`);
        await new Promise<void>((resolve) => {
          process.once("SIGINT", resolve);
          process.once("SIGTERM", resolve);
        });
      } finally {
        await proxy.close();
      }
    } finally {
      store.close();
    }
    return;
  }

  const store = new KvStore(args.dbPath);
  try {
    if (args.mode === "sessions") {
      const sessions = store.listSessions();
      if (args.json) {
        console.log(JSON.stringify({ schemaVersion: 1, sessions }, null, 2));
      } else if (sessions.length === 0) {
        console.log(`[kvdiff] No sessions found in ${args.dbPath}.`);
      } else {
        for (const s of sessions) {
          const hitPct = Math.round((s.weightedCacheHitRate ?? s.avgCacheHitRate) * 100);
          console.log(
            `${s.id} | ${s.turnCount} turns | hit ${hitPct}% | breaks ${s.breakCount} | spend $${s.totalCostUsd.toFixed(4)} | wasted -$${s.totalWastedUsd.toFixed(4)} | ${s.label}`
          );
        }
      }
      return;
    }

    if (args.mode === "report") {
      const report = buildSessionReport(store, args.sessionId);
      if (!report) {
        if (args.json) {
          console.log(JSON.stringify({ error: "session_not_found", sessionId: args.sessionId ?? null }));
        } else {
          console.error(`[kvdiff] Session not found${args.sessionId ? `: ${args.sessionId}` : ""}.`);
        }
        process.exitCode = 1;
        return;
      }
      if (args.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        const s = report.session;
        const hitPct = Math.round((s.weightedCacheHitRate ?? s.avgCacheHitRate) * 100);
        console.log(`[kvdiff] Session ${s.id} (${s.label})`);
        console.log(
          `  Turns: ${s.turnCount} | Weighted Hit: ${hitPct}% | Breaks: ${s.breakCount} | Spend: $${s.totalCostUsd.toFixed(4)} | Wasted: -$${s.totalWastedUsd.toFixed(4)}`
        );
        for (const [kind, info] of Object.entries(report.breaksByKind)) {
          console.log(`  - ${kind}: ${info.count}x (-$${info.wastedUsd.toFixed(4)}, ${info.wastedTokens.toLocaleString("en-US")} tok)`);
        }
      }
      return;
    }

    if (args.mode === "prune") {
      const result: Record<string, unknown> = { schemaVersion: 1, dbPath: args.dbPath };
      if (args.bodiesOnly) {
        const cleared = store.pruneBodiesKeepRecent(args.keepRecentBodies);
        result.bodiesCleared = cleared.bodiesCleared;
      } else {
        const olderThanMs = args.olderThanMs ?? 14 * 86_400_000;
        const pruned = store.pruneSessionsOlderThan(Date.now() - olderThanMs);
        result.sessionsDeleted = pruned.sessionsDeleted;
        result.turnsDeleted = pruned.turnsDeleted;
      }
      store.vacuum();
      if (args.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (args.bodiesOnly) {
        console.log(`[kvdiff] Cleared ${String(result.bodiesCleared)} stored request bodies and vacuumed ${args.dbPath}.`);
      } else {
        console.log(
          `[kvdiff] Pruned ${String(result.sessionsDeleted)} sessions (${String(result.turnsDeleted)} turns) and vacuumed ${args.dbPath}.`
        );
      }
      return;
    }

    if (args.mode === "serve" || args.mode === "ui") {
      const sessionId = `serve-${randomUUID().slice(0, 8)}`;
      const proxy = await createProxyServer({
        store,
        port: args.port,
        host: args.host,
        heal: args.heal,
        healCacheKey: args.healCacheKey,
        healTimestamps: args.healTimestamps,
        noStoreBody: args.noStoreBody,
        defaultSessionId: sessionId,
        upstreamAnthropic: args.upstreamAnthropic,
        upstreamOpenAi: args.upstreamOpenAi,
        upstreamGemini: args.upstreamGemini,
        upstreamLocal: args.upstreamLocal,
        onTurnRecorded: (turn) => {
          process.stderr.write(`${formatTurnLine(turn)}\n`);
        },
      });
      try {
        console.log(`[kvdiff] Listening on ${proxy.url} (${args.heal ? "HEAL ON" : "strict passthrough"})`);
        console.log(`[kvdiff] Waterfall UI: ${proxy.url}`);
        if (args.mode === "serve") {
          console.log(`[kvdiff] Point clients via ANTHROPIC_BASE_URL=${proxy.url} | OPENAI_BASE_URL=${proxy.url}/v1 | GOOGLE_GEMINI_BASE_URL=${proxy.url}`);
        }
        await new Promise<void>((resolve) => {
          process.once("SIGINT", resolve);
          process.once("SIGTERM", resolve);
        });
      } finally {
        await proxy.close();
      }
      return;
    }

    // Wrap mode: kvdiff -- <cmd...>
    const sessionId = `run-${randomUUID().slice(0, 8)}`;
    const cmdLabel = args.wrappedCommand.join(" ");

    const proxy = await createProxyServer({
      store,
      port: args.portProvided ? args.port : 0,
      host: args.host,
      heal: args.heal,
      healCacheKey: args.healCacheKey,
      healTimestamps: args.healTimestamps,
      noStoreBody: args.noStoreBody,
      defaultSessionId: sessionId,
      upstreamAnthropic: args.upstreamAnthropic,
      upstreamOpenAi: args.upstreamOpenAi,
      upstreamOpenAiIsClientBase: args.upstreamOpenAiIsClientBase,
      upstreamGemini: args.upstreamGemini,
      upstreamLocal: args.upstreamLocal,
    });

    try {
      store.createSession({
        id: sessionId,
        label: cmdLabel,
        command: cmdLabel,
        healed: args.heal || args.healCacheKey || args.healTimestamps,
      });

      process.stderr.write(
        `[kvdiff] Wrapping \`${cmdLabel}\` via ${proxy.url} (${args.heal ? "HEAL ON" : "passthrough"})\n`
      );

      let exitCode = 0;
      let commandErr: unknown;
      let hasCommandErr = false;
      try {
        exitCode = await runWrappedCommand({
          command: args.wrappedCommand,
          proxyUrl: proxy.url,
          sessionId,
          env,
        });
      } catch (err) {
        hasCommandErr = true;
        commandErr = err;
      } finally {
        try {
          const turns = store.getSessionTurns(sessionId);
          process.stderr.write(`${formatExitSummary(turns, `kvdiff ui --db "${args.dbPath}"`)}\n`);
        } catch (summaryErr) {
          if (!hasCommandErr) {
            try {
              process.stderr.write(
                `[kvdiff] warning: failed to render exit summary: ${(summaryErr as Error).message}\n`
              );
            } catch {
              // ignore secondary stderr write errors during cleanup
            }
          }
        }
      }

      if (hasCommandErr) {
        throw commandErr;
      }

      if (exitCode === 0 && (args.failOnBreak || args.minHitRate !== undefined)) {
        const gate = evaluateCiGates(store.getSessionSummary(sessionId), {
          failOnBreak: args.failOnBreak,
          minHitRate: args.minHitRate,
        });
        if (!gate.passed) {
          process.stderr.write(`[kvdiff] CI gate failed: ${gate.reasons.join("; ")}\n`);
          exitCode = 2;
        }
      }

      process.exitCode = exitCode;
    } finally {
      await proxy.close();
    }
  } finally {
    store.close();
  }
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)).toLowerCase() ===
      realpathSync(resolve(process.argv[1])).toLowerCase()
    );
  } catch {
    return resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();
  }
}

if (isDirectEntry()) {
  main().catch((err) => {
    console.error(`[kvdiff] Fatal error: ${(err as Error).message}`);
    process.exitCode = 1;
  });
}
