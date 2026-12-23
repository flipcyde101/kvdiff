import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { stripTrailingSlashes } from "../strings.js";

export interface RunWrappedOptions {
  command: string[];
  proxyUrl: string;
  sessionId: string;
  env?: NodeJS.ProcessEnv;
}

export function buildProxyEnv(
  proxyUrl: string,
  sessionId: string,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const cleanUrl = stripTrailingSlashes(proxyUrl);
  return {
    ...baseEnv,
    ANTHROPIC_BASE_URL: cleanUrl,
    OPENAI_BASE_URL: `${cleanUrl}/v1`,
    OPENAI_API_BASE: `${cleanUrl}/v1`,
    GOOGLE_GEMINI_BASE_URL: cleanUrl,
    GEMINI_API_BASE_URL: cleanUrl,
    KVDIFF_SESSION_ID: sessionId,
  };
}

/** cmd.exe's default PATHEXT, and the extensions Windows runs by name. */
const DEFAULT_PATHEXT: readonly string[] = [".COM", ".EXE", ".BAT", ".CMD"];

function isFile(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The file Windows would start for `bin`, found the way cmd.exe finds it (R04):
 * - a name whose extension is not in PATHEXT (none, or a dot inside the name such as `my.agent`)
 *   tries each PATHEXT extension first. npm puts an extensionless `#!/bin/sh` script beside every
 *   `.cmd` shim, and Windows cannot start that script (EFTYPE);
 * - a path-qualified name is looked up where it points, a bare name in each PATH directory;
 * - PATH and PATHEXT are read whatever the case of their names (`path` under Git Bash and MSYS2),
 *   and a quoted PATH entry (`"C:\\Program Files\\nodejs"`) has its quotes removed.
 * S18 (round 9):
 * - a drive-relative name (`C:claude`) is path-qualified: it is looked up where it points;
 * - PATHEXT entries are trimmed and given their dot (`CMD` is `.CMD`); a PATHEXT with none left
 *   (only spaces or semicolons) is the default `.COM;.EXE;.BAT;.CMD`;
 * - a name with a runnable extension (`claude.cmd`, `run.exe`) is also tried as written when
 *   PATHEXT does not list it, so its npm shim is still found; an existing file of that name comes
 *   before any name with an extension added.
 * Nothing found: the name as given, so the spawn error names it.
 */
export function resolveWindowsBinary(bin: string, env: NodeJS.ProcessEnv): string {
  const listed = (windowsEnv(env, "PATHEXT") ?? "")
    .split(";")
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => (e.startsWith(".") ? e : `.${e}`));
  const pathExts = listed.length > 0 ? listed : DEFAULT_PATHEXT;
  const ext = extname(bin).toUpperCase();
  const hasPathExt = ext !== "" && pathExts.some((e) => e.toUpperCase() === ext);
  const runnableAsWritten = hasPathExt || DEFAULT_PATHEXT.includes(ext);
  /**
   * The file for `base`: as written first when it has a PATHEXT (or runnable) extension and is there,
   * so `run.exe` is never passed over for a `run.exe.CMD` beside it (Astra round 10); else with an
   * extension added.
   */
  const lookIn = (base: string): string | undefined => {
    if (runnableAsWritten && isFile(base)) return base;
    if (hasPathExt) return undefined;
    for (const e of pathExts) {
      if (isFile(`${base}${e}`)) return `${base}${e}`;
    }
    return undefined;
  };

  if (bin.includes("\\") || bin.includes("/") || /^[A-Za-z]:/.test(bin)) {
    return lookIn(bin) ?? bin;
  }

  const pathDirs = (windowsEnv(env, "PATH") || "")
    .split(";")
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  for (const dir of pathDirs) {
    const found = lookIn(join(dir, bin));
    if (found) return found;
  }
  return bin;
}

/**
 * The text npm writes for a command that runs a node script (cmd-shim 4+, npm 7+): every line but
 * the last, which names the script. `claude.cmd`, `codex.cmd` and `gemini.cmd` are this file.
 */
const NPM_SHIM_HEAD = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
];
const NPM_SHIM_RUN = /^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%"  "%dp0%\\([^"%]+)" %\*$/;
/** npm's shims are about 330 bytes; nothing larger is read. */
const NPM_SHIM_MAX_BYTES = 4096;

/**
 * Exported for tests. The node executable and script an npm command shim starts, when `shimPath` is npm's shim text
 * exactly (any other batch file, a pnpm or hand-written wrapper included, is null and runs through
 * cmd.exe). Starting node itself keeps the arguments away from cmd.exe altogether (N01): nothing in
 * them is expanded, split or run, and a line break is just a character. As in the shim, a node.exe
 * beside it wins over the one on PATH; unlike cmd.exe, the current directory is never searched.
 * An npm shim with neither throws: cmd.exe would find `node` in the current directory (U06).
 */
export function npmShimTarget(shimPath: string, env: NodeJS.ProcessEnv): { node: string; script: string } | null {
  let text: string;
  try {
    if (statSync(shimPath).size > NPM_SHIM_MAX_BYTES) return null;
    text = readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }
  const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  if (lines.length !== NPM_SHIM_HEAD.length + 1 || !NPM_SHIM_HEAD.every((line, i) => lines[i] === line)) return null;
  const run = NPM_SHIM_RUN.exec(lines[NPM_SHIM_HEAD.length]);
  if (!run) return null;
  const dir = dirname(resolve(shimPath));
  const script = resolve(dir, run[1]);
  if (!isFile(script)) return null;
  const beside = join(dir, "node.exe");
  const node = isFile(beside) ? beside : nodeOnQualifiedPath(env);
  if (node !== undefined) return { node, script };
  // Neon U06: a miss on PATH returns the bare name, and a relative PATH entry a relative path;
  // either is read against the current directory, which is never searched. Nor is the shim handed
  // to cmd.exe, whose own lookup of `node` starts in the current directory.
  throw new Error(
    `cannot start ${JSON.stringify(shimPath)}: no node.exe beside it or in an absolute PATH directory. ` +
      "kvdiff never runs a node.exe from the current directory; put Node.js on PATH."
  );
}

/** A Windows path that names its drive or share: `C:\\...` or `\\\\server\\share\\...`. */
const FULLY_QUALIFIED_WINDOWS_DIR = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;

/**
 * The first `node.exe` in a fully qualified PATH directory (Neon V11). S18: the executable by its own
 * name, so a PATHEXT that lists `.COM` or `.BAT` first cannot pick another `node`, and a `node.exe.COM`
 * earlier on PATH does not hide a real `node.exe` later. A relative entry (`.`, `bin`) and a
 * drive-rooted one (`\\tools`, `C:tools`) depend on the current directory, so they are skipped rather
 * than stopping the search.
 */
function nodeOnQualifiedPath(env: NodeJS.ProcessEnv): string | undefined {
  for (const entry of (windowsEnv(env, "PATH") || "").split(";")) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!FULLY_QUALIFIED_WINDOWS_DIR.test(dir)) continue;
    const candidate = join(dir, "node.exe");
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}

/** An argument cmd.exe and a batch file's own argument splitting leave alone without quotes. */
const CMD_BARE_ARG = /^[A-Za-z0-9#$*+\-./:?@\\_]+$/;

/**
 * One word of a cmd.exe command line that reaches a batch file's program unchanged (N01). The rules
 * are those Rust's standard library adopted for batch files after CVE-2024-24576:
 * - quoted unless it is made of characters cmd.exe never treats specially, so `&|<>^(),;=` and
 *   spaces are text; a word ending in a backslash is quoted too, so a batch file's own `"%~1"`
 *   cannot have its closing quote escaped;
 * - a quote is doubled, which keeps cmd.exe inside the quotes (a backslash-escaped quote would end
 *   them and put the rest of the word on the command line), and the backslashes before a quote, or
 *   before the closing quote, are doubled as the C runtime's argument rules need;
 * - `%` becomes `%%cd:~,%`: cmd.exe has no escape for it and expands `%NAME%` inside quotes as
 *   well. The inserted `%cd:~,%` is an empty substring of the current directory, so the text comes
 *   out as the single `%` and no `%NAME%` is left for cmd.exe to find (needs `/e:ON`).
 * `!NAME!` stays text because the command line turns delayed expansion off (`/v:OFF`).
 */
function quoteBatchWord(word: string, forceQuotes = false): string {
  const quoted = forceQuotes || word.length === 0 || word.endsWith("\\") || !CMD_BARE_ARG.test(word);
  let out = "";
  let backslashes = 0;
  for (const ch of word) {
    if (ch === "\\") {
      backslashes += 1;
    } else {
      if (ch === '"') out += `${"\\".repeat(backslashes)}"`;
      else if (ch === "%") out += "%%cd:~,";
      backslashes = 0;
    }
    out += ch;
  }
  return quoted ? `"${out}${"\\".repeat(backslashes)}"` : out;
}

/**
 * The cmd.exe arguments that run a batch file with `args`. cmd.exe reads a command up to the first
 * line break and nothing can quote one, so an argument holding a line break is refused rather than
 * cut short (N01).
 */
function batchFileCommand(batchPath: string, args: string[]): string[] {
  if (/["\r\n]/.test(batchPath)) {
    throw new Error(`cannot run ${JSON.stringify(batchPath)}: a Windows batch file path cannot contain a quote or a line break.`);
  }
  const broken = args.findIndex((arg) => /[\r\n]/.test(arg));
  if (broken !== -1) {
    throw new Error(
      `cannot pass argument ${broken + 1} to ${batchPath}: it contains a line break, and cmd.exe, which runs Windows batch files ` +
        "(.cmd, .bat), would cut the command off there. Remove the line break, or start the program behind the batch file directly."
    );
  }
  const line = [quoteBatchWord(batchPath, true), ...args.map((arg) => quoteBatchWord(arg))].join(" ");
  // /s with the outer quotes: cmd.exe strips exactly that pair and reads the rest as written.
  return ["/e:ON", "/v:OFF", "/d", "/s", "/c", `"${line}"`];
}

/** A Windows environment variable by name: the names are case-insensitive there, object keys are not. */
function windowsEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name]) return env[name];
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (value && key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

/**
 * Windows' own cmd.exe, by its full path. Not %ComSpec%: the quoting above is cmd.exe's, and
 * ComSpec can name another command processor, which reads the same line differently (N01). Not a
 * bare name either, which is also looked up in the current directory.
 */
function commandProcessor(env: NodeJS.ProcessEnv): string {
  const root =
    windowsEnv(env, "SystemRoot") || windowsEnv(process.env, "SystemRoot") || windowsEnv(env, "windir") || "C:\\Windows";
  return join(root, "System32", "cmd.exe");
}

/** Exit status of a command a signal ended: 128 + the signal's number, as a shell reports it (N19). */
export function signalExitCode(signal: NodeJS.Signals): number {
  return 128 + (osConstants.signals[signal] ?? osConstants.signals.SIGINT);
}

/**
 * Signals kvdiff passes on to the wrapped command. On Windows the console signals (Ctrl+C,
 * Ctrl+Break, a closed console window) are not passed on: the console delivers them to the command
 * and to everything it started, because they share kvdiff's console. Killing the command here as
 * well would end it at once (Windows has no signal to send, only termination), and for a batch
 * file that is cmd.exe, whose program would be left running without it (N19). kvdiff only
 * listens, so that it outlives the command and still records its last turns and cleans up.
 */
const FORWARDED_SIGNALS: ReadonlyArray<{ signal: NodeJS.Signals; pass: boolean }> =
  process.platform === "win32"
    ? [
        { signal: "SIGINT", pass: false },
        { signal: "SIGBREAK", pass: false },
        { signal: "SIGHUP", pass: false },
        { signal: "SIGTERM", pass: true },
      ]
    : [
        { signal: "SIGINT", pass: true },
        { signal: "SIGHUP", pass: true },
        { signal: "SIGTERM", pass: true },
      ];

export async function runWrappedCommand(opts: RunWrappedOptions): Promise<number> {
  if (opts.command.length === 0) {
    return 1;
  }

  const [rawBin, ...args] = opts.command;
  const env = buildProxyEnv(opts.proxyUrl, opts.sessionId, opts.env);

  let spawnBin = rawBin;
  let spawnArgs = args;
  let windowsVerbatimArguments = false;

  if (process.platform === "win32") {
    const resolved = resolveWindowsBinary(rawBin, env);
    if (/\.(?:cmd|bat)$/i.test(resolved)) {
      // Node refuses to start a batch file itself (CVE-2024-27980). An npm shim is started as the
      // node script it names; any other batch file goes through cmd.exe, strictly quoted (N01).
      const shim = npmShimTarget(resolved, env);
      if (shim) {
        spawnBin = shim.node;
        spawnArgs = [shim.script, ...args];
      } else {
        spawnArgs = batchFileCommand(resolved, args);
        spawnBin = commandProcessor(env);
        windowsVerbatimArguments = true;
      }
    } else {
      spawnBin = resolved;
    }
  }

  return new Promise((resolveExit, reject) => {
    const child = spawn(spawnBin, spawnArgs, {
      stdio: "inherit",
      env,
      shell: false,
      windowsVerbatimArguments,
    });

    const listeners = FORWARDED_SIGNALS.map(({ signal, pass }) => {
      const listener = pass ? () => void child.kill(signal) : () => {};
      process.on(signal, listener);
      return { signal, listener };
    });

    const cleanup = () => {
      for (const { signal, listener } of listeners) process.off(signal, listener);
    };

    child.on("error", (err) => {
      cleanup();
      reject(err);
    });

    child.on("exit", (code, signal) => {
      cleanup();
      if (typeof code === "number") {
        resolveExit(code);
      } else if (signal) {
        resolveExit(signalExitCode(signal));
      } else {
        resolveExit(0);
      }
    });
  });
}
