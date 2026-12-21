import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { isIPv6 } from "node:net";
import { basename, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { KvStore } from "./store.js";
import { createProxyServer, type DrainResult } from "./proxy/server.js";
import { removeAccessTokenFile, writeAccessTokenFile } from "./proxy/auth.js";
import { validateUpstreamUrl } from "./proxy/upstream-url.js";
import { seedDemoSession } from "./demo/fixture.js";
import { runWrappedCommand } from "./launcher/spawn.js";
import { formatExitSummary, formatTurnLine } from "./launcher/hud.js";
import {
  compactionRejectedShortText,
  compactionStructureShown,
  otherUnknownLossNote,
  PARTIAL_LOSS_NOTE,
  POSSIBLE_COMPACTION_NOTE,
  possibleCompactionFacts,
  possibleCompactionTurnIndexes,
  sessionRecacheIsUpperBound,
  turnList,
  UPPER_BOUND_PREFIX,
  ceilFixed,
} from "./report/measure-labels.js";
import { auditLocalLogs, formatLogAuditReport, LOG_AUDIT_SCHEMA_VERSION, LogAuditError } from "./audit/logs.js";
import type { SessionSummary, TurnSummary } from "./types.js";
import { exportShareReport } from "./report/export.js";
import { SHARE_EXPORT_SCHEMA_VERSION, ShareReportError, type ShareFormat } from "./report/share.js";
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
  /** Wrap-mode gate: exit 2 if the agent compacted its context (COMPACTED turns); off by default. */
  failOnCompaction?: boolean;
  minHitRate?: number;
  sessionId?: string;
  olderThanMs?: number;
  bodiesOnly: boolean;
  keepRecentBodies: number;
  dryRun: boolean;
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
  routePrefix?: string;
  /** report: output format; "text" (default) is the console summary, md|html the redacted share report. */
  reportFormat?: "text" | ShareFormat;
  /** report --format md|html: file to write (HTML defaults to kvdiff-report-<session>.html). */
  outPath?: string;
  /** report --format md|html: overwrite an existing --out file. */
  force?: boolean;
  /** report --format md|html: add before/after diff excerpts (refused for privacy-mode turns). */
  includeExcerpts?: boolean;
  wrappedCommand: string[];
}

const DEFAULT_DB = join(homedir(), ".kvdiff", "kvdiff.db");

/**
 * Session label for a wrapped command: the executable's base name only (`claude`, `codex`), without
 * its directory, Windows extension or any argument. Arguments can hold prompts or credentials
 * (`claude -p "confidential ..."`), so they are never stored, broadcast or printed.
 */
export function sessionLabelForCommand(command: readonly string[]): string {
  const exe = command[0]?.trim();
  if (!exe) return "wrapped command";
  const name = basename(exe.replace(/\\/g, "/")).replace(/\.(exe|cmd|bat|ps1|com)$/i, "");
  return name || "wrapped command";
}

/**
 * Session label for one wrapped run: the executable name plus the last four characters of the
 * run's session ID (`claude #3c4d`), so two runs of the same tool can be told apart in the UI and
 * `kvdiff sessions` while still carrying no argument.
 */
export function sessionLabelForRun(command: readonly string[], sessionId: string): string {
  return `${sessionLabelForCommand(command)} #${sessionId.slice(-4)}`;
}

/** Directory for kvdiff's per-user files (`KVDIFF_HOME`, default `~/.kvdiff`). */
export function kvdiffHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.KVDIFF_HOME && env.KVDIFF_HOME.trim() ? resolve(env.KVDIFF_HOME) : join(homedir(), ".kvdiff");
}

/** The bind host whose token file keeps the original `ui-token-<port>` name. */
const DEFAULT_HOST = "127.0.0.1";

/**
 * Per-listener file holding the session API token of the kvdiff listening on `host:port`, for
 * scripts and agents: `$KVDIFF_HOME/ui-token-<port>` for the default host 127.0.0.1, and
 * `$KVDIFF_HOME/ui-token-<host>-<port>` for any other bind address, so two listeners that share a
 * port on different local addresses (N2) never share a credential file. A host with characters
 * that are not safe in a file name (an IPv6 literal) is written with those replaced and a short
 * hash of the exact host appended, so distinct hosts never map to one name. User-only; each
 * instance removes only its own file on clean shutdown.
 */
export function accessTokenFilePath(env: NodeJS.ProcessEnv = process.env, port: number, host = DEFAULT_HOST): string {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (h === DEFAULT_HOST) return join(kvdiffHome(env), `ui-token-${port}`);
  const safe = h.replace(/[^a-z0-9.-]/g, "_");
  const tag = safe === h ? safe : `${safe}-${createHash("sha256").update(h).digest("hex").slice(0, 8)}`;
  return join(kvdiffHome(env), `ui-token-${tag}-${port}`);
}


/**
 * `$KVDIFF_HOME/ui-token`: a copy of the most recently started instance's token, for the common
 * single-instance case. Removed on shutdown only while it still holds that instance's token.
 */
export function latestAccessTokenFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(kvdiffHome(env), "ui-token");
}

/** Test seams for long-running modes. Defaults: console.log and waiting for a shutdown signal. */
export interface MainHooks {
  log?: (line: string) => void;
  untilShutdown?: () => Promise<void>;
  /**
   * Whether a stream is an interactive terminal (default: its isTTY). The tokenized sign-in link
   * is printed only to a terminal; captured output (CI logs, pipes, files) gets the token file path.
   */
  isInteractive?: (stream: "stdout" | "stderr") => boolean;
}

function defaultIsInteractive(stream: "stdout" | "stderr"): boolean {
  return Boolean((stream === "stdout" ? process.stdout : process.stderr).isTTY);
}

/** Write this instance's token file and the `ui-token` latest-instance copy. Returns the per-listener path. */
function publishAccessToken(env: NodeJS.ProcessEnv, host: string, port: number, token: string): string {
  const file = accessTokenFilePath(env, port, host);
  writeAccessTokenFile(file, token);
  writeAccessTokenFile(latestAccessTokenFilePath(env), token);
  return file;
}

/** Remove this instance's token files; files holding another instance's token are left alone. */
function withdrawAccessToken(env: NodeJS.ProcessEnv, host: string, port: number, token: string): void {
  removeAccessTokenFile(accessTokenFilePath(env, port, host), token);
  removeAccessTokenFile(latestAccessTokenFilePath(env), token);
}

/**
 * How to open the UI. On a terminal: the tokenized link. Otherwise the plain address plus the
 * token file, so retained logs never hold the live credential.
 */
function signInLine(proxy: { url: string; uiUrl: string }, tokenFile: string, interactive: boolean): string {
  if (interactive) return proxy.uiUrl;
  const base = proxy.uiUrl.slice(0, proxy.uiUrl.indexOf("?"));
  return `${base} (sign in: append ?token=<token> from ${tokenFile}; link not printed because output is not a terminal)`;
}

/** Signals that ask kvdiff to stop; Ctrl+Break (SIGBREAK) exists on Windows only. */
const SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] =
  process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Listen for a shutdown signal instead of letting it end the process: `received` resolves with the
 * first one, and the caller finishes its cleanup (token file, proxy) in its own order (N19).
 * Later signals are ignored until `disarm()` removes the listeners.
 */
function armShutdownSignals(): { received: Promise<NodeJS.Signals>; disarm: () => void } {
  let resolveReceived!: (signal: NodeJS.Signals) => void;
  const received = new Promise<NodeJS.Signals>((r) => (resolveReceived = r));
  const listeners = SHUTDOWN_SIGNALS.map((signal) => {
    const listener = () => resolveReceived(signal);
    process.on(signal, listener);
    return { signal, listener };
  });
  return {
    received,
    disarm: () => {
      for (const { signal, listener } of listeners) process.off(signal, listener);
    },
  };
}

/**
 * How serve, ui and --demo wait to stop (R08): the test hook when given, else every shutdown
 * signal, armed until `done()` after the cleanup, so a second signal cannot cut it short.
 */
function shutdownWaiter(hook: MainHooks["untilShutdown"]): { wait: () => Promise<unknown>; done: () => void } {
  if (hook) return { wait: hook, done: () => {} };
  const shutdown = armShutdownSignals();
  return { wait: () => shutdown.received, done: shutdown.disarm };
}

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
  const ms = Math.round(value * mult);
  // R17: prune computes Date.now() - ms and prints it as a date; past the Date range that threw
  // after the database had been changed.
  if (!Number.isFinite(ms) || ms > MAX_DURATION_MS) {
    throw new Error(`Invalid duration "${raw}": at most 36500d (100 years)`);
  }
  return ms;
}

/** The longest --older-than: 100 years, far inside the Date range from any current time. */
const MAX_DURATION_MS = 36_500 * 86_400_000;

function printHelp(): void {
  console.log(`kvdiff v${KVDIFF_VERSION} - Local prompt-cache byte-diff proxy & prefix healer

Usage:
  kvdiff -- <command...>          Wrap an agent CLI (claude, codex, gemini, opencode)
  kvdiff serve [options]          Run standalone local proxy + waterfall UI
  kvdiff ui [options]             Open waterfall UI for existing ~/.kvdiff/kvdiff.db
  kvdiff sessions [--json]        List recorded sessions from SQLite DB
  kvdiff report [id] [--json]     Print session cache report (defaults to latest session)
  kvdiff report [id] --format md|html [--out <file>] [--force] [--include-excerpts]
                                  Shareable one-page report, redacted (see "Share reports" below)
  kvdiff prune [options]          Prune old sessions or stored request bodies + VACUUM
  kvdiff audit-logs [options]     Audit local Claude Code & Codex JSONL logs offline
  kvdiff --demo [options]         Launch pre-baked 17-turn Claude+MCP & Antigravity/Gemini demo

  One command per run. Anything kvdiff would not use is an error (exit 1), never ignored: a command
  to wrap that is not after "--", an empty "--", a second session id, a CI gate outside wrap mode,
  an option the command does not read (--demo --db, sessions --heal, serve --json).
  The session id of report may stand before or after its options.

Options:
  --port <n>                      Local port (default: 4318)
  --host <addr>                   Bind host (default: 127.0.0.1): a host name or IP address. With a
                                  wildcard (0.0.0.0, ::) kvdiff listens on every interface; the
                                  wrapped command and the printed links use its loopback address
  --heal                          Opt-in: reorder tool definitions by name (lossless)
  --heal-cache-key                Opt-in: inject stable prompt_cache_key (OpenAI chat/responses)
  --heal-timestamps               Opt-in: pin whole clock lines (a line that is only "Current time: ...")
                                  in system prompts
  --no-store-body                 Privacy mode: no request text in SQLite, the API or reports
                                  (bodies and diff excerpts stay in memory; offsets/paths kept)
  --fail-on-break                 Wrap mode CI gate: exit 2 if any cache break occurs (a context
                                  compaction, COMPACTED, is expected and does not count)
  --fail-on-compaction            Wrap mode CI gate: exit 2 if the agent compacted its context,
                                  whether kvdiff confirmed it (COMPACTED) or reports it as a possible
                                  compaction; exit 3 if a turn is only shaped like one or could
                                  not be judged
  --min-hit-rate <pct>            Wrap mode CI gate: exit 2 if weighted hit rate < pct (0-100);
                                  exit 3 (insufficient data) if no turn after warm-up had measured usage
  --json                          Machine-readable JSON output (sessions, report, prune, audit-logs)
  --format <fmt>                  For report: text (default), md, html, or json (same as --json)
  --out <file>                    For report --format md|html: write to <file> (Markdown otherwise goes
                                  to stdout; HTML defaults to ./kvdiff-report-<session>.html); a folder
                                  is an error (write_failed, EISDIR)
  --force                         For report --format md|html: overwrite an existing --out file
  --include-excerpts              For report --format md|html: add raw before/after prompt excerpts
                                  at every break (clipped to 400 characters, NOT scrubbed; the report
                                  and receipt are then marked redacted: false, excerpts: "raw").
                                  Refused for turns recorded with --no-store-body
  --older-than <dur>              For prune: age limit, e.g. 14d, 24h (sessions: by latest turn; default 14d)
  --bodies-only                   For prune: keep sessions/metadata/metrics; clear stored raw request
                                  bodies and the diagnosis excerpts that were cut from them
  --keep <n>                      For prune: keep newest N stored bodies/session (default: 2); requires --bodies-only
  --dry-run                       For prune: preview exactly what would be deleted or cleared; change nothing
  --claude-dir <dir>              For audit-logs: override Claude Code projects directory
  --codex-dir <dir>               For audit-logs: override Codex sessions directory
  --path <file|dir>               For audit-logs: scan a specific JSONL file or directory
                                  (a missing or unreadable explicit path exits 1 with error code
                                  AUDIT_PATH_NOT_FOUND or AUDIT_PATH_UNREADABLE; JSON under --json)
  --min-prompt <n>                For audit-logs: minimum prompt size for loss detection (default: 10000)
  --db <path>                     SQLite DB path (default: ~/.kvdiff/kvdiff.db); a blank path is an
                                  error, never SQLite's temporary database
  --upstream-anthropic <url>      Override Anthropic API base URL
  --upstream-openai <url>         Override OpenAI API base URL
  --upstream-gemini <url>         Override Google Gemini / Antigravity API base URL
  --upstream-local <url>          Route OpenAI-compatible traffic to local llama.cpp/vLLM
                                  Each --upstream-* value must be an http:// or https:// URL with a
                                  host; a blank or malformed one is an error (exit 1), never ignored
  --route-prefix <path>           Path clients put before provider routes (e.g. /gw for /gw/v1/messages);
                                  only exact generation routes are recorded, everything else streams through
  -v, --version                   Show version
  -h, --help                      Show this help

Session API (UI data at /__kvdiff/api/*):
  On a terminal, serve, ui, --demo and wrap mode print http://127.0.0.1:<port>/?token=<t>; open
  it in the browser. When output is captured (CI, pipes, files) the token is never printed: the
  address and the token file are printed instead. Each instance writes its token to
  ~/.kvdiff/ui-token-<port> ($KVDIFF_HOME when set; ui-token-<host>-<port> when --host is not
  127.0.0.1, so listeners sharing a port on different addresses keep separate files), user-only,
  and removes only its own file on clean shutdown; ~/.kvdiff/ui-token holds the most recently
  started instance's token.
  Scripts: send "Authorization: Bearer <t>". Missing/wrong token: HTTP 401
  {"error":{"code":"unauthorized"}}. Proxy traffic to providers never needs the token.

Share reports (report --format md|html):
  Redacted by default: no prompt or response text, diff excerpts, request bodies, session command
  or label, endpoints, hostnames, file paths, database path, keys or headers. Model names appear
  only when they are recognised public model names ("local model" / "unlisted model" otherwise);
  unknown diagnosis kinds get a generic sentence. JSON paths keep array indexes and known schema
  keys; other keys show as […]. Unknown figures read "unknown" or "Price unknown", never $0;
  approximate costs and incomplete generations are marked. Shows provider, models, turns, time span
  (date to the day), weighted hit rate, breaks (turn, kind, byte, path, tokens re-read, cost or
  "price unknown"), heal notes, pricing date and kvdiff version, with a "Made with kvdiff" footer.
  Never overwrites a file without --force. Errors exit 1 with a code (session_not_found,
  output_exists, excerpts_unavailable, write_failed, publish_unsupported); under --json as
  {"error":{"code":...}}, and success prints {"schemaVersion":2,"format","sessionId","path",
  "bytes","redacted","excerpts","excerptsIncluded","excerptCount"}: "redacted":false and
  "excerpts":"raw" with --include-excerpts. A file is written whole to a temporary file next to
  the target, then published in one step: renamed over it with --force, hard-linked without
  (atomic, never replacing a file). A failed write therefore leaves any earlier report untouched
  and never a half-written one, and kvdiff never deletes the destination. Where hard links are
  unavailable (FAT32, exFAT, some network shares) a new report cannot be published that way, so
  without --force it is refused with publish_unsupported and nothing is written: pass --force
  (rename; replaces a file already at that path) or choose another --out location. Other
  filesystem failures are write_failed with the
  errno. Permissions on POSIX: a new report is created 0600 and --force keeps the replaced file's
  mode. Windows ignores these modes: the report gets the folder's inherited permissions (ACLs),
  also under --force.

Prune rules:
  kvdiff prune [--older-than <dur>]
      Deletes whole sessions whose latest turn (or creation time, if the session has no turns)
      is older than <dur> (default 14d). A session with any recent turn is kept in full.
  kvdiff prune --bodies-only [--keep <n>] [--older-than <dur>]
      Clears stored request bodies; turns, usage and diagnoses stay. A body is cleared only when it
      is outside the newest <n> stored bodies of its session (default 2; turns without a stored
      body are not counted) AND, if --older-than is given, its turn is older than <dur>.
      For privacy, the diagnosis excerpts cut from a cleared body are cleared too: in that turn and
      in any turn that used it as its baseline, which can be a turn that KEEPS its own body. The
      excerpt count is reported separately from the body list (offsets, paths and summaries stay).
  Rejected before the database is opened: --keep without --bodies-only, and --keep, --bodies-only,
  --older-than or --dry-run with any command other than prune.
  Add --dry-run to preview. Every run reports what changed; add --json for a structured result.

CI gate exit codes (wrap mode, when the wrapped command exits 0):
  0  every requested gate passed
  2  a gate failed: a cache break under --fail-on-break, a compaction under --fail-on-compaction,
     or a measured hit rate below --min-hit-rate
  3  insufficient data: --min-hit-rate had no turn to judge (only warm-ups, or no usage reported),
     --fail-on-break or --fail-on-compaction had no recorded turn at all, --fail-on-compaction met
     a turn shaped like a compaction whose evidence is partial or a compaction candidate kvdiff
     could not judge, a turn was still being recorded
     10 s after the command exited, storing a turn failed, or a successful (2xx) response could
     not be read
  The hit rate is token-weighted over every turn except warm-ups (FIRST_TURN) and turns without
  measured usage. A failure outranks insufficient data; a non-zero command exit is passed through.`);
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
    dryRun: false,
    dbPath: DEFAULT_DB,
    wrappedCommand,
  };

  const requireValue = (flag: string, nextIdx: number): string => {
    if (nextIdx >= kvArgs.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return kvArgs[nextIdx];
  };

  let keepProvided = false;
  let formatProvided = false;
  let jsonFlag = false;
  let format: string | undefined;
  let demo = false;
  // Every word that is neither an option nor an option's value, in order (N05).
  const words: string[] = [];
  // Every option given, for the per-command checks (Neon V22).
  const given = new Set<string>();
  for (let i = 0; i < kvArgs.length; i++) {
    const arg = kvArgs[i];
    if (arg.startsWith("--")) given.add(arg);
    if (arg === "-h" || arg === "--help") {
      parsed.mode = "help";
      return parsed;
    } else if (arg === "-v" || arg === "--version") {
      parsed.mode = "version";
      return parsed;
    } else if (arg === "--demo") {
      demo = true;
    } else if (arg === "--heal") {
      parsed.heal = true;
    } else if (arg === "--heal-cache-key") {
      parsed.healCacheKey = true;
    } else if (arg === "--heal-timestamps") {
      parsed.healTimestamps = true;
    } else if (arg === "--no-store-body") {
      parsed.noStoreBody = true;
    } else if (arg === "--json") {
      jsonFlag = true;
    } else if (arg === "--fail-on-break") {
      parsed.failOnBreak = true;
    } else if (arg === "--fail-on-compaction") {
      parsed.failOnCompaction = true;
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
      keepProvided = true;
    } else if (arg === "--dry-run") {
      parsed.dryRun = true;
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
      parsed.host = parseHostOption(requireValue("--host", ++i));
    } else if (arg === "--db") {
      parsed.dbPath = requireValue("--db", ++i);
      // Neon V09: "" (an unset `--db "$KVDIFF_DB"`) is SQLite's temporary database, deleted on close.
      if (parsed.dbPath.trim() === "") throw new Error(`Invalid --db "${parsed.dbPath}": expected a file path`);
    } else if (arg === "--upstream-anthropic") {
      parsed.upstreamAnthropic = validateUpstreamUrl("--upstream-anthropic", requireValue("--upstream-anthropic", ++i));
    } else if (arg === "--upstream-openai") {
      parsed.upstreamOpenAi = validateUpstreamUrl("--upstream-openai", requireValue("--upstream-openai", ++i));
    } else if (arg === "--upstream-gemini") {
      parsed.upstreamGemini = validateUpstreamUrl("--upstream-gemini", requireValue("--upstream-gemini", ++i));
    } else if (arg === "--upstream-local") {
      parsed.upstreamLocal = validateUpstreamUrl("--upstream-local", requireValue("--upstream-local", ++i));
    } else if (arg === "--route-prefix") {
      parsed.routePrefix = requireValue("--route-prefix", ++i);
    } else if (arg === "--format") {
      const raw = requireValue("--format", ++i);
      if (raw !== "json" && raw !== "text" && raw !== "md" && raw !== "html") {
        throw new Error(`Invalid --format "${raw}": expected text, md, html or json`);
      }
      // The last --format wins; `json` is the same as --json and leaves the report a text one.
      format = raw;
      formatProvided = true;
    } else if (arg === "--out") {
      parsed.outPath = requireValue("--out", ++i);
      // Neon U15: "" (an unset `--out "$OUT"`) resolves to the current directory itself.
      if (parsed.outPath.trim() === "") throw new Error(`Invalid --out "${parsed.outPath}": expected a file path`);
    } else if (arg === "--force") {
      parsed.force = true;
    } else if (arg === "--include-excerpts") {
      parsed.includeExcerpts = true;
    } else if (arg.startsWith("-")) {
      // A command given without "--" usually fails here first, on one of its own options.
      if (words.length > 0 && !COMMAND_WORDS.has(words[0])) throw unknownCommandError(words[0]);
      throw new Error(`Unknown option: ${arg}. Run "kvdiff --help" for usage.`);
    } else {
      words.push(arg);
    }
  }
  parsed.json = jsonFlag || format === "json";
  if (format === "text" || format === "md" || format === "html") parsed.reportFormat = format;
  resolveCommand(parsed, { words, demo, separator: sepIdx >= 0, anyArgs: kvArgs.length > 0 });

  validateGateOptions(parsed);
  validatePruneOptions(parsed, keepProvided);
  validateReportOptions(parsed, formatProvided);
  validateAuditLogsOptions(parsed);
  validateModeOptions(parsed.mode, given);

  // Capture the child's current destinations before buildProxyEnv redirects it to
  // localhost. Explicit upstream flags retain priority; standalone serve/ui
  // keep their existing defaults.
  if (parsed.mode === "wrap") {
    // An empty variable is no upstream, as before; one that is set must be a usable URL (Neon V03).
    const inherited = (...names: string[]): string | undefined => {
      const name = names.find((n) => env[n]);
      return name === undefined ? undefined : validateUpstreamUrl(name, env[name]!);
    };
    if (parsed.upstreamOpenAi === undefined) {
      const inheritedOpenAi = inherited("OPENAI_BASE_URL", "OPENAI_API_BASE");
      if (inheritedOpenAi) {
        parsed.upstreamOpenAi = inheritedOpenAi;
        parsed.upstreamOpenAiIsClientBase = true;
      }
    }
    parsed.upstreamAnthropic ??= inherited("ANTHROPIC_BASE_URL");
    parsed.upstreamGemini ??= inherited("GOOGLE_GEMINI_BASE_URL", "GEMINI_API_BASE_URL");
  }

  return parsed;
}

/**
 * --host: a host name or an IP address (IPv6 with or without brackets), never blank, a URL or a
 * host:port pair (N21). A blank host used to start a listener whose UI refused every request.
 * S11 (round 3): never an IPv6 zone (`fe80::1%eth0`). No URL carries one as written: WHATWG URL
 * parsers (browsers, Node's fetch, the SDKs) reject `http://[fe80::1%eth0]:4318`, and kvdiff's
 * own Host and Origin checks read the header the same way, so every request was refused.
 */
function parseHostOption(raw: string): string {
  const value = raw.trim();
  const bracketed = value.startsWith("[") && value.endsWith("]");
  const bare = bracketed ? value.slice(1, -1) : value;
  // R07: brackets only around an IPv6 address. A name or IPv4 address in brackets cannot be
  // listened on.
  const [address, ...zone] = bare.split("%");
  if (bare.includes(":") && isIPv6(address) && zone.length > 0) {
    throw new Error(
      `Invalid --host ${JSON.stringify(raw)}: an IPv6 zone ("%${zone.join("%")}") cannot be used, because clients cannot reach a ` +
        `zoned address by URL. Use the address without the zone, a global or loopback address (::1), or :: for every interface.`
    );
  }
  const valid = bare.includes(":") ? isIPv6(bare) : !bracketed && /^[A-Za-z0-9._-]+$/.test(bare);
  if (!valid) {
    throw new Error(`Invalid --host ${JSON.stringify(raw)}: expected a host name or IP address, e.g. 127.0.0.1, localhost or ::1`);
  }
  return value;
}

/** The commands named by a word (`kvdiff serve`); `--demo` and `-- <command>` are the other two. */
const COMMAND_WORDS: ReadonlySet<string> = new Set(["serve", "ui", "sessions", "report", "prune", "audit-logs"]);

function unknownCommandError(word: string): Error {
  return new Error(
    `Unknown command ${JSON.stringify(word)}. To run a command through kvdiff put it after "--" (kvdiff [options] -- <command...>); run "kvdiff --help" for the commands.`
  );
}

/**
 * N05: decide the mode from the words on the command line, and refuse every word kvdiff would not
 * use. Nothing is ignored: an ignored word has exported the latest session instead of the one
 * named after the options, printed the help (exit 0) for a CI gate whose command lacked `--`, and
 * dropped the command of `kvdiff serve -- claude`. Only the first word is ever quoted in a
 * message: later words of a command given without `--` can be prompt text.
 */
function resolveCommand(
  parsed: ParsedArgs,
  seen: { words: string[]; demo: boolean; separator: boolean; anyArgs: boolean }
): void {
  const { words } = seen;
  const quoted = (word: string) => JSON.stringify(word);
  const named = seen.demo ? "--demo" : words.length > 0 && COMMAND_WORDS.has(words[0]) ? words[0] : null;
  if (seen.separator) {
    if (parsed.wrappedCommand.length === 0) {
      throw new Error('Missing command after "--". Usage: kvdiff [options] -- <command...>');
    }
    if (named !== null) {
      throw new Error(`${quoted(named)} cannot be combined with a command after "--": run either "kvdiff ${named}" or "kvdiff [options] -- <command...>".`);
    }
    if (words.length > 0) {
      throw new Error(`Unexpected argument ${quoted(words[0])} before "--". Usage: kvdiff [options] -- <command...>`);
    }
    return; // wrap mode, set from the wrapped command
  }
  if (seen.demo) {
    if (words.length > 0) throw new Error(`"--demo" cannot be combined with ${quoted(words[0])}. Usage: kvdiff --demo [options]`);
    parsed.mode = "demo";
    return;
  }
  if (words.length === 0) {
    if (seen.anyArgs) {
      throw new Error('No command given. To run a command through kvdiff put it after "--" (kvdiff [options] -- <command...>); run "kvdiff --help" for the other commands.');
    }
    return; // bare `kvdiff`: help
  }
  const [command, ...operands] = words;
  if (!COMMAND_WORDS.has(command)) throw unknownCommandError(command);
  parsed.mode = command as ParsedArgs["mode"];
  if (command === "report") {
    if (operands.length > 1) {
      throw new Error(`"kvdiff report" takes at most one session id, got ${operands.length}. Run "kvdiff sessions" for the ids.`);
    }
    if (operands.length === 1) {
      // Neon V10: "" (an unset `kvdiff report "$SESSION_ID"`) is no id, never "the latest session".
      if (operands[0].trim() === "") throw new Error(`Invalid session id ${quoted(operands[0])}: expected an id from "kvdiff sessions"`);
      parsed.sessionId = operands[0];
    }
  } else if (operands.length > 0) {
    throw new Error(`Unexpected argument ${quoted(operands[0])} after "${command}". Run "kvdiff --help" for usage.`);
  }
}

/** The CI gates judge a wrapped command's session; anywhere else they would be silently ignored. */
function validateGateOptions(parsed: ParsedArgs): void {
  if (parsed.mode === "wrap") return;
  const gates = [
    parsed.failOnBreak ? "--fail-on-break" : null,
    parsed.failOnCompaction ? "--fail-on-compaction" : null,
    parsed.minHitRate !== undefined ? "--min-hit-rate" : null,
  ].filter((f): f is string => f !== null);
  if (gates.length > 0) {
    throw new Error(`${gates.join(", ")} ${gates.length > 1 ? "apply" : "applies"} only to a wrapped command: kvdiff [options] -- <command...>`);
  }
}

/** Options of the proxy (serve, ui and wrap mode); --demo uses only --port, --host and --heal. */
const PROXY_OPTIONS = [
  "--port",
  "--host",
  "--heal",
  "--heal-cache-key",
  "--heal-timestamps",
  "--no-store-body",
  "--upstream-anthropic",
  "--upstream-openai",
  "--upstream-gemini",
  "--upstream-local",
  "--route-prefix",
] as const;

/** The proxy, storage and output options each command reads; the other commands' checks cover the rest. */
const MODE_OPTIONS: Partial<Record<ParsedArgs["mode"], readonly string[]>> = {
  serve: [...PROXY_OPTIONS, "--db"],
  ui: [...PROXY_OPTIONS, "--db"],
  wrap: [...PROXY_OPTIONS, "--db"],
  demo: ["--port", "--host", "--heal"],
  sessions: ["--db", "--json"],
  report: ["--db", "--json"],
  prune: ["--db", "--json"],
  "audit-logs": ["--json"],
};

/**
 * Neon V22: a proxy, storage or --json option the command does not read is an error, never
 * silently ignored (--demo --db, sessions --heal, serve --json).
 */
function validateModeOptions(mode: ParsedArgs["mode"], given: ReadonlySet<string>): void {
  const reads = MODE_OPTIONS[mode];
  if (reads === undefined) return;
  const unused = [...PROXY_OPTIONS, "--db", "--json"].filter((f) => given.has(f) && !reads.includes(f));
  if (unused.length === 0) return;
  const command = mode === "wrap" ? "kvdiff [options] -- <command...>" : mode === "demo" ? "kvdiff --demo" : `kvdiff ${mode}`;
  throw new Error(
    `"${command}" does not use ${unused.join(", ")}; remove ${unused.length > 1 ? "them" : "it"}. Run "kvdiff --help" for the options of each command.`
  );
}

/** Reject prune option combinations that would otherwise be silently ignored or misread. */
function validatePruneOptions(parsed: ParsedArgs, keepProvided: boolean): void {
  if (parsed.mode !== "prune") {
    const pruneOnly = [
      parsed.bodiesOnly ? "--bodies-only" : null,
      keepProvided ? "--keep" : null,
      parsed.olderThanMs !== undefined ? "--older-than" : null,
      parsed.dryRun ? "--dry-run" : null,
    ].filter((f): f is string => f !== null);
    if (pruneOnly.length > 0) {
      throw new Error(
        `${pruneOnly.join(", ")} ${pruneOnly.length > 1 ? "apply" : "applies"} only to "kvdiff prune". Run "kvdiff --help" for the prune rules.`
      );
    }
    return;
  }
  if (keepProvided && !parsed.bodiesOnly) {
    throw new Error(
      `--keep only applies with --bodies-only (it limits how many stored request bodies each session keeps). ` +
        `To delete whole sessions use "kvdiff prune --older-than <dur>"; to clear bodies use "kvdiff prune --bodies-only --keep <n>".`
    );
  }
}

/**
 * R17: audit-logs options elsewhere would be ignored, and so would --claude-dir and --codex-dir
 * beside --path, which scans only the path it names.
 */
function validateAuditLogsOptions(parsed: ParsedArgs): void {
  const auditOnly = [
    parsed.claudeDir !== undefined ? "--claude-dir" : null,
    parsed.codexDir !== undefined ? "--codex-dir" : null,
    parsed.auditPath !== undefined ? "--path" : null,
    parsed.minPromptTokens !== undefined ? "--min-prompt" : null,
  ].filter((f): f is string => f !== null);
  if (parsed.mode !== "audit-logs") {
    if (auditOnly.length > 0) {
      throw new Error(`${auditOnly.join(", ")} ${auditOnly.length > 1 ? "apply" : "applies"} only to "kvdiff audit-logs".`);
    }
    return;
  }
  const dirs = auditOnly.filter((f) => f === "--claude-dir" || f === "--codex-dir");
  if (parsed.auditPath !== undefined && dirs.length > 0) {
    throw new Error(`--path scans only the file or directory it names, so it cannot be combined with ${dirs.join(" or ")}.`);
  }
}

/** Reject report-only options elsewhere, and share-report options without --format md|html. */
function validateReportOptions(parsed: ParsedArgs, formatProvided: boolean): void {
  const shareOnly = [
    parsed.outPath !== undefined ? "--out" : null,
    parsed.force ? "--force" : null,
    parsed.includeExcerpts ? "--include-excerpts" : null,
  ].filter((f): f is string => f !== null);
  if (parsed.mode !== "report") {
    const reportOnly = [formatProvided ? "--format" : null, ...shareOnly].filter((f): f is string => f !== null);
    if (reportOnly.length > 0) {
      throw new Error(`${reportOnly.join(", ")} ${reportOnly.length > 1 ? "apply" : "applies"} only to "kvdiff report".`);
    }
    return;
  }
  const share = parsed.reportFormat === "md" || parsed.reportFormat === "html";
  if (!share && shareOnly.length > 0) {
    throw new Error(`${shareOnly.join(", ")} ${shareOnly.length > 1 ? "require" : "requires"} --format md|html.`);
  }
}

/**
 * Startup status derived from every flag that can change forwarded requests. Only reports
 * passthrough when none of them is on; otherwise names each enabled transformation.
 */
export function describeRequestMutations(flags: { heal: boolean; healCacheKey: boolean; healTimestamps: boolean }): string {
  const active: string[] = [];
  if (flags.heal) active.push("tool reordering by name (--heal)");
  if (flags.healTimestamps) active.push("timestamp pinning (--heal-timestamps)");
  if (flags.healCacheKey) active.push("prompt_cache_key injection (--heal-cache-key)");
  return active.length === 0 ? "passthrough, requests forwarded unmodified" : `HEAL ON: ${active.join(", ")}`;
}

/**
 * JSON schema versions of `kvdiff sessions --json` and `kvdiff report --json`.
 * Version 2: unavailable costs are null, never 0. Turns carry costStatus
 * (priced | local | unpriced | unmeasured | legacy) and costUsd: number | null; diagnosis.wastedUsd and
 * diagnosis.cacheHitRate are nullable; usage.reported lists the counters the provider sent. Sessions
 * add knownCostUsd, pricedTurnCount, localTurnCount, unpricedTurnCount, unpricedByReason,
 * priceCoverage, knownWastedUsd, unpricedWasteTurnCount, wasteUnknownTurnCount (turns whose loss is
 * unknown, added without a version change) and hitRateTurnCount; totalCostUsd and
 * totalWastedUsd are null unless every turn's figure is known; avgCacheHitRate, weightedCacheHitRate
 * and the cost components are null when nothing backs them. breaksByKind entries add unpricedTurns
 * and their wastedUsd is null when no turn of that kind has a known dollar loss.
 */
export const SESSIONS_SCHEMA_VERSION = 2 as const;
export const REPORT_SCHEMA_VERSION = 2 as const;

export interface BreakKindSummary {
  count: number;
  /** Known dollar loss over this kind's turns; null when none of them has a known figure. */
  wastedUsd: number | null;
  /** Turns of this kind whose dollar loss is unknown (their tokens are still counted). */
  unpricedTurns: number;
  wastedTokens: number;
}

export interface SessionReportPayload {
  schemaVersion: typeof REPORT_SCHEMA_VERSION;
  session: SessionSummary;
  breaksByKind: Record<string, BreakKindSummary>;
  turns: TurnSummary[];
}

export function buildSessionReport(store: KvStore, sessionId?: string): SessionReportPayload | null {
  const sessions = store.listSessions();
  const target = sessionId !== undefined ? sessions.find((s) => s.id === sessionId) : sessions[0];
  if (!target) return null;

  const turns = store.getSessionTurnSummaries(target.id);
  const breaksByKind: Record<string, BreakKindSummary> = {};
  for (const t of turns) {
    const k = t.diagnosis.kind;
    // N12: the turns the session's breakCount counts, so the list adds up to it. A compaction is an
    // expected re-cache (compactionCount) and an incomplete generation's counters can be partial.
    if (k === "NONE" || k === "FIRST_TURN" || k === "USAGE_UNAVAILABLE" || k === "COMPACTED") continue;
    if (isIncompleteGeneration(t)) continue;
    const entry = breaksByKind[k] ?? { count: 0, wastedUsd: null, unpricedTurns: 0, wastedTokens: 0 };
    entry.count += 1;
    if (t.diagnosis.wastedUsd === null) entry.unpricedTurns += 1;
    else entry.wastedUsd = (entry.wastedUsd ?? 0) + t.diagnosis.wastedUsd;
    entry.wastedTokens += t.diagnosis.wastedTokens ?? 0;
    breaksByKind[k] = entry;
  }

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    session: target,
    breaksByKind,
    turns,
  };
}

/** A generation the provider did not complete: an error status or a stream without its end. */
function isIncompleteGeneration(t: Pick<TurnSummary, "generationStatus">): boolean {
  return t.generationStatus !== undefined && t.generationStatus !== "complete";
}

/**
 * Text-report lines for the turns the break list leaves out (N12): compactions, with their one-time
 * re-cache, possible compactions (a note on a turn of another kind, so no count names them),
 * compaction candidates the store did not use (with the reason), and incomplete generations.
 */
export function formatNotBreakLines(report: SessionReportPayload): string[] {
  const s = report.session;
  const lines: string[] = [];
  if (s.compactionCount > 0) {
    // The totals bound the compactions' own share when new items followed a summary: "at most".
    const bound = sessionRecacheIsUpperBound(s) ? UPPER_BOUND_PREFIX : "";
    const tokens = `${s.compactionRecacheTokens.toLocaleString("en-US")} tok`;
    const recache =
      s.compactionRecacheUsd === null
        ? `price unknown, ${bound}${tokens}`
        : // 8A06: a bound is rounded up, so the figure shown still bounds the share.
          `${bound}$${bound ? ceilFixed(s.compactionRecacheUsd, 4) : s.compactionRecacheUsd.toFixed(4)}, ${tokens}`;
    lines.push(
      `  ${s.compactionCount} context ${s.compactionCount === 1 ? "compaction" : "compactions"} (expected, not a break; one-time re-cache ${recache})`
    );
  }
  const possible = possibleCompactionTurnIndexes(report.turns);
  if (possible.length > 0) {
    lines.push(
      `  ${possible.length} possible context ${possible.length === 1 ? "compaction" : "compactions"} (${turnList(possible)}: ${POSSIBLE_COMPACTION_NOTE})`
    );
  }
  // Turns checked as a compaction of an earlier turn and not compared with it, with the reason.
  const rejected = report.turns.filter((t) => t.diagnosis.compactionCandidateRejected);
  if (rejected.length > 0) {
    const shown = rejected
      .slice(0, 8)
      .map((t) => `turn ${t.turnIndex}: ${compactionRejectedShortText(t.diagnosis.compactionCandidateRejected!)}`)
      .join("; ");
    const more = rejected.length > 8 ? `; and ${rejected.length - 8} more` : "";
    lines.push(`  ${rejected.length} compaction ${rejected.length === 1 ? "candidate" : "candidates"} not used (${shown}${more})`);
  }
  const incomplete = report.turns.filter(isIncompleteGeneration).length;
  if (incomplete > 0) {
    lines.push(
      `  ${incomplete} incomplete ${incomplete === 1 ? "generation" : "generations"} (provider error or unfinished generation; usage can be partial, not counted as breaks)`
    );
  }
  return lines;
}

/**
 * Session spend for text output: "$8.0000", "$8.0000 known + 3 unpriced turns", "$0.0000 (local)",
 * or "price unknown (3 turns)". Never prints a $0 for turns whose price is unknown.
 */
export function formatSessionSpend(
  s: Pick<SessionSummary, "turnCount" | "knownCostUsd" | "localTurnCount" | "unpricedTurnCount">
): string {
  if (s.turnCount === 0) return "no turns";
  if (s.knownCostUsd === null) return `price unknown (${plural(s.unpricedTurnCount, "turn")})`;
  const known = `$${s.knownCostUsd.toFixed(4)}`;
  if (s.unpricedTurnCount > 0) return `${known} known + ${plural(s.unpricedTurnCount, "unpriced turn")}`;
  return s.localTurnCount === s.turnCount ? `${known} (local)` : known;
}

/**
 * Dollars re-paid on misses: "-$0.4100", "-$0.4100 known + 1 unpriced miss", "price unknown (1 miss)".
 * N17: the known sum is the total only when `totalWastedUsd` is not null. With a turn whose loss is
 * unknown besides the unpriced misses (a failed or unmeasured generation) it reads
 * "-$0.4100 known + 2 turns unmeasured or unpriced (partial)", as the exit summary does; without a
 * wasteUnknownTurnCount (an older summary) the turns are not counted.
 */
export function formatSessionWasted(
  s: Pick<SessionSummary, "knownWastedUsd" | "totalWastedUsd" | "unpricedWasteTurnCount" | "wasteUnknownTurnCount">
): string {
  const unknown = s.unpricedWasteTurnCount;
  // Turns whose loss is unknown besides the unpriced misses, counted when the summary has the count.
  // R11 / 8A04: kept with no known dollars too.
  const others = otherUnknownLossNote(s);
  if (s.knownWastedUsd === null) {
    if (unknown > 0) return `price unknown (${plural(unknown, "miss", "misses")})${others !== null ? ` ${others}` : ""}`;
    return others !== null ? `n/a (${others.replace(/^\+ /, "")})` : "n/a";
  }
  // A loss is shown as negative; nothing lost (or less than four places show) has no sign.
  const shown = s.knownWastedUsd.toFixed(4);
  const known = Number(shown) === 0 ? `$${shown.replace(/^-/, "")}` : `-$${shown}`;
  const misses = unknown > 0 ? ` + ${plural(unknown, "unpriced miss", "unpriced misses")}` : "";
  if (others !== null) return `${known} known${misses} ${others} (partial)`;
  if (unknown > 0) return `${known} known${misses}`;
  return s.totalWastedUsd === null ? `${known} known ${PARTIAL_LOSS_NOTE} (partial)` : known;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "90%", or "n/a" when no turn after warm-up had measured usage. */
export function formatHitRate(s: Pick<SessionSummary, "weightedCacheHitRate">): string {
  return s.weightedCacheHitRate === null ? "n/a" : `${Math.round(s.weightedCacheHitRate * 100)}%`;
}

export type CiGateStatus = "passed" | "failed" | "insufficient_data";

/**
 * Wrap-mode exit codes when a gate does not pass (the wrapped command exited 0):
 * 2 = a gate failed on measured data; 3 = a gate could not be judged (no measured turns, a recording
 * that is missing, or under --fail-on-compaction a turn that is only shaped like a compaction).
 * A failure outranks missing data. A non-zero exit from the wrapped command is passed through.
 */
export const CI_GATE_EXIT_CODES = { failed: 2, insufficient_data: 3 } as const;

/**
 * Wrap mode: how long to wait after the wrapped command exits for turns still being recorded
 * (a client can read the end of a streamed response before kvdiff has stored it).
 */
export const RECORDING_DRAIN_TIMEOUT_MS = 10_000;

export interface CiGateResult {
  status: CiGateStatus;
  /** True only for status "passed". */
  passed: boolean;
  reasons: string[];
}

/**
 * N31: whether a hit rate (0..1) is below a percentage, ignoring the last few bits of either
 * number. `rate * 100 < percent` failed a rate exactly at the threshold whenever the product lost
 * a bit (0.58 * 100 is 57.99999999999999), and dividing the threshold instead moves the same
 * error to fractional thresholds (0.9 / 100 is 0.009000000000000001). Both numbers are within
 * two units in the last place of their true values, so a gap of at most four is not a difference;
 * one token short of the threshold is still far larger than that for any real session.
 */
export function hitRateBelow(rate: number, percent: number): boolean {
  const threshold = percent / 100;
  return rate < threshold && threshold - rate > 4 * Number.EPSILON * threshold;
}

/**
 * A failing rate as a percentage that reads below the threshold: one decimal as elsewhere, cut
 * (not rounded) to more only when rounding would print the threshold itself ("58.0% is below 58%").
 */
function failingRateText(rate: number, percent: number): string {
  let text = (rate * 100).toFixed(1);
  for (let digits = 1; Number(text) >= percent && digits <= 9; digits++) {
    text = (Math.floor(rate * 100 * 10 ** digits) / 10 ** digits).toFixed(digits);
  }
  return text;
}

export interface CiGateOptions {
  failOnBreak: boolean;
  failOnCompaction?: boolean;
  minHitRate?: number;
}

/**
 * S01: evidence gaps that say a rejected candidate was never a compaction. A compaction opens with
 * the agent's summary and keeps the tools and system prompt; a request that does neither is another
 * conversation or a subagent under the same system prompt (see CHANGELOG Known limitations: such a
 * request is not seen by --fail-on-compaction). Only a candidate that opened with the summary under
 * the same context and still could not be judged may make the gate report insufficient data.
 */
const NEVER_COMPACTION_GAPS: readonly string[] = ["no_summary_marker", "context_changed"];

/**
 * The turns with a possible-compaction note, for --fail-on-compaction. The session's
 * compactionCount counts confirmed compactions only (kind COMPACTED): those whose cache accounting
 * is proven. The gate asks something else, whether the agent compacted at all, and a real
 * compaction is usually reported as a possible one, because a provider's token counts rarely show
 * that the kept part was served from cache.
 * - shown: the request is an agent's own compaction (see compactionStructureShown); only the link
 *   to the turn it compacted, or the cache service, is unproven.
 * - partial: the history is shaped like a compaction, but a structural check failed or was not
 *   recorded. It may be one; the gate cannot tell. A compaction candidate the store did not use
 *   because its evidence was incomplete (reason evidence_incomplete) is partial too (R05), unless
 *   its gaps show it was never one (see NEVER_COMPACTION_GAPS).
 * - unjudged: a compaction candidate nothing could judge (reason not_judged), for example because
 *   the earlier turn's body was no longer available. It may have been one (R05).
 * The other rejection reasons (opener_sent_before, not_compaction) are judged answers: not one.
 */
function possibleCompactionTurns(turns: readonly TurnSummary[]): { shown: number[]; partial: number[]; unjudged: number[] } {
  const shown: number[] = [];
  const partial: number[] = [];
  const unjudged: number[] = [];
  for (const t of turns) {
    const facts = possibleCompactionFacts(t.diagnosis);
    if (facts) {
      (compactionStructureShown(facts) ? shown : partial).push(t.turnIndex);
      continue;
    }
    // Compared as a string: a stored row can carry a value the type of the build reading it does not list.
    const rejected = t.diagnosis.compactionCandidateRejected;
    const reason: string | undefined = rejected?.reason;
    // An absent gap list proves nothing, so the candidate stays partial.
    const gaps: readonly unknown[] | undefined = Array.isArray(rejected?.evidenceGaps) ? rejected.evidenceGaps : undefined;
    const neverCompaction = gaps?.some((g) => typeof g === "string" && NEVER_COMPACTION_GAPS.includes(g)) ?? false;
    if (reason === "evidence_incomplete" && !neverCompaction) partial.push(t.turnIndex);
    else if (reason === "not_judged") unjudged.push(t.turnIndex);
  }
  return { shown, partial, unjudged };
}

/**
 * Judge the requested gates. `recording` is the proxy's drain result: a turn still in progress,
 * a recording that failed and a 2xx response kvdiff could not read all mean the session data is
 * incomplete, so an otherwise passing gate reports insufficient data instead. `turns` are the
 * session's turns: --fail-on-compaction reads their possible-compaction notes, so a run that
 * compacted never passes because its compaction could not be confirmed (see possibleCompactionTurns).
 * They must be read with `summary` in one snapshot (KvStore.getSessionSnapshot, as
 * evaluateSessionGates does): only the count is checked here, not which rows they are (Astra 8A03).
 */
export function evaluateCiGates(
  summary: SessionSummary | null,
  opts: CiGateOptions,
  recording?: DrainResult,
  turns?: readonly TurnSummary[]
): CiGateResult {
  const failures: string[] = [];
  const insufficient: string[] = [];

  if (opts.failOnBreak) {
    if (summary && summary.breakCount > 0) {
      failures.push(`cache breaks detected (${summary.breakCount} > 0)`);
    } else if (!summary || summary.turnCount === 0) {
      insufficient.push("--fail-on-break cannot be checked: no turns were recorded");
    }
  }
  if (opts.failOnCompaction) {
    // Astra 8A03 (round 11): only the session's own turns count, each recorded turn (row) once.
    // Neon V15: deduplicated once, so the coverage count and the possible compactions agree.
    const own =
      turns === undefined
        ? undefined
        : [...new Map(turns.filter((t) => typeof summary?.id !== "string" || t.sessionId === summary.id).map((t) => [t.id, t])).values()];
    const possible = possibleCompactionTurns(own ?? []);
    // 8A03: without the turns no possible compaction can be seen, so a pass would prove nothing.
    // Round 9: the same for a list that misses some of the recorded turns.
    if (summary && summary.turnCount > 0 && summary.compactionCount === 0) {
      const supplied = own === undefined ? null : own.length;
      if (supplied === null) {
        insufficient.push("--fail-on-compaction cannot be checked: the session's turns were not supplied");
      } else if (supplied < summary.turnCount) {
        insufficient.push(`--fail-on-compaction cannot be checked: ${supplied} of the session's ${summary.turnCount} turns were supplied`);
      }
    }
    const count = (summary?.compactionCount ?? 0) + possible.shown.length;
    if (count > 0) {
      const n = possible.shown.length;
      const unconfirmed = n > 0 ? `; ${n} reported as ${n === 1 ? "a possible compaction" : "possible compactions"}: ${turnList(possible.shown)}` : "";
      failures.push(`context compactions detected (${count} > 0${unconfirmed})`);
    } else if (!summary || summary.turnCount === 0) {
      insufficient.push("--fail-on-compaction cannot be checked: no turns were recorded");
    }
    if (possible.partial.length > 0) {
      insufficient.push(
        `--fail-on-compaction cannot be checked: ${turnList(possible.partial)} ${possible.partial.length === 1 ? "is" : "are"} ` +
          "shaped like a context compaction, but the evidence is partial (possible compaction)"
      );
    }
    if (possible.unjudged.length > 0) {
      insufficient.push(
        `--fail-on-compaction cannot be checked: ${turnList(possible.unjudged)} may be a context compaction that could not be judged ` +
          "(kvdiff could not compare it with the earlier turn)"
      );
    }
  }
  if (opts.minHitRate !== undefined) {
    const rate = summary?.weightedCacheHitRate ?? null;
    if (rate === null) {
      insufficient.push(
        `--min-hit-rate ${opts.minHitRate}% cannot be checked: no turns with measured cache usage after warm-up ` +
          `(${summary?.turnCount ?? 0} recorded turns)`
      );
    } else if (hitRateBelow(rate, opts.minHitRate)) {
      failures.push(`weighted cache hit rate ${failingRateText(rate, opts.minHitRate)}% is below --min-hit-rate ${opts.minHitRate}%`);
    }
  }
  if (recording) {
    if (!recording.drained) {
      insufficient.push(`${recording.pending} turn recording(s) did not finish in time`);
    }
    if (recording.failed > 0) {
      insufficient.push(`${recording.failed} turn recording(s) failed to be stored`);
    }
    if (recording.unreadable > 0) {
      insufficient.push(`${recording.unreadable} successful response(s) could not be read, so their turns are missing`);
    }
  }
  const status: CiGateStatus = failures.length > 0 ? "failed" : insufficient.length > 0 ? "insufficient_data" : "passed";
  return { status, passed: status === "passed", reasons: [...failures, ...insufficient] };
}

/**
 * Wrap mode's gates, judged on the stored session. --fail-on-compaction also needs the session's
 * turns, where a compaction that could not be confirmed is recorded (see evaluateCiGates).
 */
export function evaluateSessionGates(store: KvStore, sessionId: string, opts: CiGateOptions, recording?: DrainResult): CiGateResult {
  if (!opts.failOnCompaction) return evaluateCiGates(store.getSessionSummary(sessionId), opts, recording);
  // Astra 8A03: the summary and its turns from one snapshot, so the turns are the rows it counts.
  const { summary, turns } = store.getSessionSnapshot(sessionId);
  return evaluateCiGates(summary, opts, recording, turns);
}

function runPrune(store: KvStore, args: ParsedArgs): void {
  const now = Date.now();
  const dryRun = args.dryRun;
  const prefix = dryRun ? "[kvdiff] Dry run: would" : "[kvdiff]";
  const tail = dryRun ? "Nothing was changed." : `Vacuumed ${args.dbPath}.`;

  if (args.bodiesOnly) {
    const cutoffMs = args.olderThanMs !== undefined ? now - args.olderThanMs : undefined;
    const res = store.pruneBodies({ keepPerSession: args.keepRecentBodies, cutoffMs, dryRun });
    if (!dryRun) store.vacuum();
    if (args.json) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: 1,
            dbPath: args.dbPath,
            target: "bodies",
            dryRun,
            criteria: {
              keepPerSession: args.keepRecentBodies,
              olderThanMs: args.olderThanMs ?? null,
              cutoffMs: cutoffMs ?? null,
            },
            bodiesCleared: res.bodiesCleared,
            excerptsCleared: res.excerptsCleared,
            sessions: res.sessions,
            excerptTurns: res.excerptTurns,
          },
          null,
          2
        )
      );
      return;
    }
    const age = cutoffMs !== undefined ? `, turns before ${new Date(cutoffMs).toISOString()}` : "";
    console.log(
      `${dryRun ? `${prefix} clear` : `${prefix} Cleared`} ${res.bodiesCleared} stored request bodies across ${res.sessions.length} sessions ` +
        `(keeping the newest ${args.keepRecentBodies} stored per session${age}). ${tail}`
    );
    for (const s of res.sessions) {
      console.log(`  - ${s.sessionId}: bodies of turns ${s.turnIndexes.join(", ")}`);
    }
    console.log(
      `  Diagnosis excerpts ${dryRun ? "to clear" : "cleared"}: ${res.excerptsCleared} turn(s), counting turns that keep their ` +
        `own body but used a cleared body as their baseline (offsets, paths and summaries stay).`
    );
    for (const s of res.excerptTurns) {
      console.log(`  - ${s.sessionId}: excerpts of turns ${s.turnIndexes.join(", ")}`);
    }
    return;
  }

  const olderThanMs = args.olderThanMs ?? 14 * 86_400_000;
  const cutoffMs = now - olderThanMs;
  const res = store.pruneSessionsOlderThan(cutoffMs, { dryRun });
  if (!dryRun) store.vacuum();
  if (args.json) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: 1,
          dbPath: args.dbPath,
          target: "sessions",
          dryRun,
          criteria: { olderThanMs, cutoffMs, ageBasis: "latest_turn_or_creation" },
          sessionsDeleted: res.sessionsDeleted,
          turnsDeleted: res.turnsDeleted,
          sessions: res.sessions,
        },
        null,
        2
      )
    );
    return;
  }
  console.log(
    `${dryRun ? `${prefix} delete` : `${prefix} Pruned`} ${res.sessionsDeleted} sessions (${res.turnsDeleted} turns) ` +
      `with no activity since ${new Date(cutoffMs).toISOString()}. ${tail}`
  );
  for (const s of res.sessions) {
    console.log(`  - ${s.sessionId}: ${s.turnCount} turns, last activity ${new Date(s.lastActivityMs).toISOString()}`);
  }
}

/** `report --format md|html`: write the redacted share report, or a coded error (JSON under --json). */
function runShareReport(report: SessionReportPayload | null, args: ParsedArgs, format: ShareFormat): void {
  const fail = (err: ShareReportError): void => {
    if (args.json) console.log(JSON.stringify({ schemaVersion: SHARE_EXPORT_SCHEMA_VERSION, error: err.toJSON() }, null, 2));
    else console.error(`[kvdiff] ${err.code}: ${err.message}`);
    process.exitCode = 1;
  };
  if (!report) {
    fail(
      new ShareReportError("session_not_found", `Session not found${args.sessionId !== undefined ? `: ${args.sessionId}` : " (no sessions recorded)"}.`, {
        sessionId: args.sessionId ?? null,
      })
    );
    return;
  }
  let res;
  try {
    res = exportShareReport(report, {
      format,
      outPath: args.outPath,
      force: args.force === true,
      includeExcerpts: args.includeExcerpts === true,
      version: KVDIFF_VERSION,
    });
  } catch (err) {
    if (err instanceof ShareReportError) {
      fail(err);
      return;
    }
    throw err;
  }
  const { content, ...receipt } = res;
  const rawWarning =
    "contains raw prompt excerpts (--include-excerpts), clipped but not scrubbed: they can hold file paths, " +
    "hostnames, keys or other private text. Read every excerpt before sharing.";
  if (args.json) {
    console.log(JSON.stringify(res.path === null ? { ...receipt, content } : receipt, null, 2));
  } else if (res.path === null) {
    console.log(content.replace(/\n$/, ""));
    // stdout holds the report itself, so the warning goes to stderr.
    if (!res.redacted) console.error(`[kvdiff] Warning: this report ${rawWarning}`);
  } else if (res.redacted) {
    console.log(`[kvdiff] Wrote ${format === "html" ? "HTML" : "Markdown"} report (redacted): ${res.path}`);
  } else {
    console.log(`[kvdiff] Wrote ${format === "html" ? "HTML" : "Markdown"} report (NOT fully redacted): ${res.path}`);
    console.error(`[kvdiff] Warning: this report ${rawWarning}`);
  }
}

export async function main(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  hooks: MainHooks = {}
): Promise<void> {
  const log = hooks.log ?? ((line: string) => console.log(line));
  const isInteractive = hooks.isInteractive ?? defaultIsInteractive;
  let args: ParsedArgs;
  try {
    args = parseArgs(argv, env);
  } catch (err) {
    const message = (err as Error).message;
    const sepIdx = argv.indexOf("--");
    const ownArgs = sepIdx >= 0 ? argv.slice(0, sepIdx) : argv;
    // R17: `--format json` asks for JSON as --json does (the last --format wins).
    let lastFormat: string | undefined;
    ownArgs.forEach((a, i) => {
      if (a === "--format") lastFormat = ownArgs[i + 1];
    });
    if (ownArgs.includes("--json") || lastFormat === "json") {
      console.log(JSON.stringify({ schemaVersion: 1, error: "invalid_arguments", message }));
    } else {
      console.error(`[kvdiff] Invalid arguments: ${message}`);
    }
    process.exitCode = 1;
    return;
  }
  if (args.mode === "help") {
    printHelp();
    return;
  }

  if (args.mode === "version") {
    console.log(`kvdiff v${KVDIFF_VERSION}`);
    return;
  }

  if (args.mode === "audit-logs") {
    let report;
    try {
      report = auditLocalLogs({
        claudeDir: args.claudeDir,
        codexDir: args.codexDir,
        path: args.auditPath,
        minPromptTokens: args.minPromptTokens,
      });
    } catch (err) {
      if (!(err instanceof LogAuditError)) throw err;
      if (args.json) {
        console.log(JSON.stringify({ schemaVersion: LOG_AUDIT_SCHEMA_VERSION, error: err.toJSON() }, null, 2));
      } else {
        console.error(`[kvdiff] ${err.code}: ${err.message}`);
      }
      process.exitCode = 1;
      return;
    }
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatLogAuditReport(report));
    }
    return;
  }

  if (args.mode === "demo") {
    const store = new KvStore(":memory:");
    let shutdown: ReturnType<typeof shutdownWaiter> | null = null;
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
        const tokenFile = publishAccessToken(env, args.host, proxy.port, proxy.accessToken);
        log(`[kvdiff] Demo mode ready -> ${signInLine(proxy, tokenFile, isInteractive("stdout"))}`);
        log(`[kvdiff] Open that link to view the UI. Session API token for scripts: ${tokenFile}`);
        log(`[kvdiff] Seeded 17-turn Claude Code + MCP session (Turn 14 cache bust + Turn 15 --heal + Turn 17 /compact) & Antigravity/Gemini session.`);
        log(`[kvdiff] Press Ctrl+C to stop.`);
        shutdown = shutdownWaiter(hooks.untilShutdown);
        await shutdown.wait();
      } finally {
        withdrawAccessToken(env, args.host, proxy.port, proxy.accessToken);
        await proxy.close();
      }
    } finally {
      store.close();
      shutdown?.done();
    }
    return;
  }

  const store = new KvStore(args.dbPath);
  let serveShutdown: ReturnType<typeof shutdownWaiter> | null = null;
  try {
    if (args.mode === "sessions") {
      const sessions = store.listSessions();
      if (args.json) {
        console.log(JSON.stringify({ schemaVersion: SESSIONS_SCHEMA_VERSION, sessions }, null, 2));
      } else if (sessions.length === 0) {
        console.log(`[kvdiff] No sessions found in ${args.dbPath}.`);
      } else {
        for (const s of sessions) {
          const hitPct = formatHitRate(s);
          console.log(
            `${s.id} | ${s.turnCount} turns | hit ${hitPct} | breaks ${s.breakCount} | spend ${formatSessionSpend(s)} | wasted ${formatSessionWasted(s)} | ${s.label}`
          );
        }
      }
      return;
    }

    if (args.mode === "report") {
      const report = buildSessionReport(store, args.sessionId);
      if (args.reportFormat === "md" || args.reportFormat === "html") {
        runShareReport(report, args, args.reportFormat);
        return;
      }
      if (!report) {
        if (args.json) {
          console.log(JSON.stringify({ error: "session_not_found", sessionId: args.sessionId ?? null }));
        } else {
          console.error(`[kvdiff] Session not found${args.sessionId !== undefined ? `: ${args.sessionId}` : ""}.`);
        }
        process.exitCode = 1;
        return;
      }
      if (args.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        const s = report.session;
        const hitPct = formatHitRate(s);
        console.log(`[kvdiff] Session ${s.id} (${s.label})`);
        console.log(
          `  Turns: ${s.turnCount} | Weighted Hit: ${hitPct} | Breaks: ${s.breakCount} | Spend: ${formatSessionSpend(s)} | Wasted: ${formatSessionWasted(s)}`
        );
        if (s.priceCoverage !== null && s.priceCoverage < 1) {
          const r = s.unpricedByReason;
          const why = [
            r.unpriced > 0 ? `${r.unpriced} without a verified rate` : "",
            r.unmeasured > 0 ? `${r.unmeasured} with incomplete usage` : "",
            r.legacy > 0 ? `${r.legacy} recorded before kvdiff 0.2 pricing` : "",
          ].filter(Boolean);
          console.log(
            `  Priced: ${s.pricedTurnCount} of ${s.turnCount} turns (${Math.round(s.priceCoverage * 100)}%); unpriced: ${why.join(", ")}`
          );
        }
        for (const [kind, info] of Object.entries(report.breaksByKind)) {
          const usd =
            info.wastedUsd === null
              ? "price unknown"
              : `-$${info.wastedUsd.toFixed(4)}${info.unpricedTurns > 0 ? ` known + ${info.unpricedTurns} unpriced` : ""}`;
          console.log(`  - ${kind}: ${info.count}x (${usd}, ${info.wastedTokens.toLocaleString("en-US")} tok)`);
        }
        for (const line of formatNotBreakLines(report)) console.log(line);
      }
      return;
    }

    if (args.mode === "prune") {
      runPrune(store, args);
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
        routePrefix: args.routePrefix,
        onTurnRecorded: (turn) => {
          process.stderr.write(`${formatTurnLine(turn)}\n`);
        },
      });
      try {
        const tokenFile = publishAccessToken(env, args.host, proxy.port, proxy.accessToken);
        log(`[kvdiff] Listening on ${proxy.url} (${describeRequestMutations(args)})`);
        log(`[kvdiff] Waterfall UI: ${signInLine(proxy, tokenFile, isInteractive("stdout"))}`);
        log(`[kvdiff] Session API token for scripts: ${tokenFile} (send as Authorization: Bearer <token>)`);
        if (args.mode === "serve") {
          // N21: a wildcard bind address is not one a client can connect to.
          log(
            `[kvdiff] Point clients via ANTHROPIC_BASE_URL=${proxy.clientUrl} | OPENAI_BASE_URL=${proxy.clientUrl}/v1 | GOOGLE_GEMINI_BASE_URL=${proxy.clientUrl}` +
              (proxy.clientUrl === proxy.url ? "" : " (on this machine; from another one, use this machine's address)")
          );
        }
        serveShutdown = shutdownWaiter(hooks.untilShutdown);
        await serveShutdown.wait();
      } finally {
        withdrawAccessToken(env, args.host, proxy.port, proxy.accessToken);
        await proxy.close();
      }
      return;
    }

    // Wrap mode: kvdiff -- <cmd...>
    const sessionId = `run-${randomUUID().slice(0, 8)}`;
    // Executable name only: argument values never reach SQLite, the API, SSE or the console.
    const cmdLabel = sessionLabelForCommand(args.wrappedCommand);
    const hiddenArgs = Math.max(0, args.wrappedCommand.length - 1);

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
      routePrefix: args.routePrefix,
    });

    let tokenFile: string | null = null;
    // Armed once the wrapped command has exited (while it runs, the launcher handles signals).
    let shutdown: ReturnType<typeof armShutdownSignals> | null = null;
    try {
      tokenFile = publishAccessToken(env, args.host, proxy.port, proxy.accessToken);
      store.createSession({
        id: sessionId,
        label: sessionLabelForRun(args.wrappedCommand, sessionId),
        command: cmdLabel,
        healed: args.heal || args.healCacheKey || args.healTimestamps,
      });

      process.stderr.write(
        `[kvdiff] Wrapping \`${cmdLabel}\`${hiddenArgs > 0 ? ` (${hiddenArgs} argument${hiddenArgs === 1 ? "" : "s"} not shown)` : ""} via ${proxy.clientUrl} (${describeRequestMutations(args)})\n` +
          `[kvdiff] Live UI for this run: ${signInLine(proxy, tokenFile, isInteractive("stderr"))}\n`
      );

      let exitCode = 0;
      let recordingDrain: DrainResult = { drained: true, pending: 0, failed: 0, unreadable: 0 };
      let commandErr: unknown;
      let hasCommandErr = false;
      try {
        exitCode = await runWrappedCommand({
          command: args.wrappedCommand,
          proxyUrl: proxy.clientUrl,
          sessionId,
          env,
        });
      } catch (err) {
        hasCommandErr = true;
        commandErr = err;
      } finally {
        // N19: the launcher's signal listeners are gone with the command. A signal from here on
        // must not end the process before the token file is withdrawn and the proxy closed; it
        // only cuts the wait for recordings short.
        shutdown = armShutdownSignals();
        // Turns from the command's last responses can still be in flight; read results only after.
        // The same scope as the summary and gates: this run's session only (A07).
        const interruptedBy = await Promise.race([
          proxy.drainRecordings(RECORDING_DRAIN_TIMEOUT_MS, { sessionId }).then((drain) => {
            recordingDrain = drain;
            return null;
          }),
          shutdown.received,
        ]);
        if (interruptedBy !== null) {
          recordingDrain = await proxy.drainRecordings(0, { sessionId });
          process.stderr.write(`[kvdiff] ${interruptedBy} received: no longer waiting for turn recordings.\n`);
        }
        if (!recordingDrain.drained) {
          process.stderr.write(
            `[kvdiff] warning: ${recordingDrain.pending} turn recording(s) still in progress ` +
              `${interruptedBy !== null ? "when kvdiff was interrupted" : `after ${RECORDING_DRAIN_TIMEOUT_MS} ms`}; ` +
              `the summary and CI gates leave them out.\n`
          );
        }
        if (recordingDrain.failed > 0 || recordingDrain.unreadable > 0) {
          process.stderr.write(
            `[kvdiff] warning: ${recordingDrain.failed} turn recording(s) failed and ${recordingDrain.unreadable} successful ` +
              `response(s) could not be read; the summary leaves them out and CI gates report insufficient data.\n`
          );
        }
        try {
          // Summaries only: the exit summary never needs (or decompresses) request bodies.
          const turns = store.getSessionTurnSummaries(sessionId);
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

      if (exitCode === 0 && (args.failOnBreak || args.failOnCompaction || args.minHitRate !== undefined)) {
        // A pass judged without every turn is not a pass: the drain result goes into the gate.
        const gate = evaluateSessionGates(
          store,
          sessionId,
          { failOnBreak: args.failOnBreak, failOnCompaction: args.failOnCompaction, minHitRate: args.minHitRate },
          recordingDrain
        );
        if (gate.status === "failed") {
          process.stderr.write(`[kvdiff] CI gate failed: ${gate.reasons.join("; ")}\n`);
          exitCode = CI_GATE_EXIT_CODES.failed;
        } else if (gate.status === "insufficient_data") {
          process.stderr.write(`[kvdiff] CI gate: insufficient data: ${gate.reasons.join("; ")}\n`);
          exitCode = CI_GATE_EXIT_CODES.insufficient_data;
        }
      }

      process.exitCode = exitCode;
    } finally {
      // Unconditional, as in serve and demo: publishing can fail after its first file (Neon V16).
      // Only files still holding this run's token are removed.
      withdrawAccessToken(env, args.host, proxy.port, proxy.accessToken);
      try {
        // This run's recordings were drained above, before the summary and the gates were read;
        // waiting again cannot change what was reported (N06).
        await proxy.close({ drainTimeoutMs: 0 });
      } finally {
        shutdown?.disarm();
      }
    }
  } finally {
    store.close();
    serveShutdown?.done();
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
