# kvdiff

**Zero-code local proxy that pinpoints the exact UTF-8 byte breaking your LLM prompt cache (Anthropic, OpenAI, Google Gemini / Antigravity, `llama.cpp`/vLLM), tallies wasted dollars, and optionally auto-heals prefixes live.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node >=24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org)
[![Zero Native Addons](https://img.shields.io/badge/native%20addons-0%20(node%3Asqlite)-informational.svg)](#architecture)

[![kvdiff finds the one byte that broke the prompt cache](./docs/kvdiff-readme-loop.gif)](https://youtu.be/lbXAKDCFzos)

**Watch the 6 minute explainer:** [One byte made this AI agent turn cost 7x more](https://youtu.be/lbXAKDCFzos)  
**Try it in your browser:** [the playable kvdiff demo](https://flipcyde101.github.io/kvdiff/), no install or API key

[![Watch the 15-second kvdiff demo](https://github.com/flipcyde101/kvdiff/releases/download/v0.1.0/kvdiff-poster.png)](https://github.com/flipcyde101/kvdiff/releases/download/v0.1.0/kvdiff-scoped-demo.mp4)

[Watch the 15-second kvdiff demo (MP4)](https://github.com/flipcyde101/kvdiff/releases/download/v0.1.0/kvdiff-scoped-demo.mp4)

![kvdiff prompt-cache waterfall and byte-diff inspector](./docs/hero-waterfall.png)

**Try the demo:** `npx @drod915/kvdiff --demo`

## The problem

Prompt caching can cut the input cost of a long agent session sharply (cached input is billed at a fraction of the normal rate), but only while the start of every request stays byte-for-byte identical. One reordered tool definition or one timestamp in the system prompt can silently put part or all of that prompt back at full price, and by default the provider only reports token counts. Its opt-in diagnostics name the part that changed, not the exact text.

kvdiff sits between your agent and the provider as a local proxy, compares each request with the previous one byte by byte, and tells you what kind of break it was, the exact byte offset and JSON path of the first change when there is one, and an estimated cost when the usage and price are known.

---

## See a Prompt-Cache Bust in 5 Seconds (Zero API Keys Required)

```bash
npx @drod915/kvdiff --demo
```

Prints a link such as `http://127.0.0.1:4318/?token=...` and serves two simulated sessions there. Open that exact link: the token signs this browser in to the local session API (see [Session API access](#session-api-access)). The cache hit rates and dollar amounts are illustrative figures from the demo fixture. Actual cache reuse depends on the provider and whether the matching prefix is still warm.

1. **Claude Code + 15 MCP Tools (17 turns):** The first request starts at 0% in the simulation, followed by turns with a seeded 94% cache hit rate. On **Turn 14**, a simulated `mcp-github` reconnect changes the tool order. `kvdiff` highlights the differing byte and shows an estimated cost from the fixture. **Turn 15** illustrates `--heal` restoring tool order and displays a seeded 97% cache hit rate (simulated: `--heal` does not change real Claude Code requests yet). **Turn 17** is a `/compact`: 16 messages become a summary plus the next request, the tools and system prompt (78,000 tokens) are still read from cache, and the 4,800 rewritten tokens are cached once more, reported as `COMPACTED` with its one-time cost.
2. **Antigravity / Gemini 2.5 Pro (5 turns):** Catches a volatile timestamp injected into `$.systemInstruction.parts[0].text` on Turn 4.


> Record the demo in a terminal with `vhs demo/kvdiff.tape`.

### What the demo records (checked on the v0.1.0 line)

With the demo running you can read the same data the UI shows from the local API, using the token kvdiff wrote at startup:

```bash
curl -s -H "Authorization: Bearer $(cat ~/.kvdiff/ui-token-4318)" \
  http://127.0.0.1:4318/__kvdiff/api/sessions/demo-claude-mcp/turns
```

Trimmed real output for turn 14 (Windows 11, Node 24.19, built from `main`). The session itself is a seeded fixture, so the token counts and dollar figures are illustrative; the byte diff and classification are computed by kvdiff:

```json
{
  "turnIndex": 14,
  "provider": "anthropic",
  "usage": { "inputTokens": 2100, "cacheReadTokens": 0, "cacheWriteTokens": 109500 },
  "diagnosis": {
    "kind": "TOOL_REORDER",
    "byteOffset": 1670,
    "jsonPath": "$.tools[9].name",
    "summary": "Tool definitions reordered at $.tools[9].name (byte 1670). Enable --heal to sort tools deterministically.",
    "wastedUsd": 0.37674,
    "cacheHitRate": 0
  }
}
```

The demo makes no provider calls and needs no API keys. Stop it with Ctrl+C.

## Install

| How | Command |
|---|---|
| Run without installing | `npx @drod915/kvdiff --demo` |
| Install globally | `npm install -g @drod915/kvdiff` (then run `kvdiff`) |
| From source | `git clone https://github.com/flipcyde101/kvdiff && cd kvdiff && npm ci && npm run build && node dist/cli.js --help` |

Needs Node 24 or newer (kvdiff uses the built-in `node:sqlite`, so there are no native addons to compile). Traffic is stored locally in `~/.kvdiff/kvdiff.db`; pass `--db <path>` to put it somewhere else (a blank path, such as an unset `--db "$KVDIFF_DB"`, is an error rather than a temporary database that would be lost on exit). An option the command does not read is an error (exit 1) rather than ignored: `--demo` takes only `--port`, `--host` and `--heal`, `sessions`, `report` and `prune` take no proxy options, `audit-logs` takes no `--db`, and `serve`, `ui` and wrap mode take no `--json`.

---

## Quick Start

Wrap any coding agent CLI with zero code changes:

```bash
# Claude Code (Anthropic Messages API)
npx @drod915/kvdiff -- claude

# Codex CLI / OpenCode (OpenAI Responses & Chat APIs)
npx @drod915/kvdiff -- codex

# Gemini CLI / Antigravity API workflows (Google Gemini API)
npx @drod915/kvdiff -- gemini

# Opt-in deterministic tool-schema healing, shown with a local model
# (a request kvdiff cannot read in full is forwarded as sent: see "What --heal leaves alone";
#  Claude Code's requests are forwarded as sent for now: see "Roadmap")
npx @drod915/kvdiff serve --heal --upstream-local http://127.0.0.1:8080
```

In wrap mode, the host and path of an existing `GOOGLE_GEMINI_BASE_URL` are
used for the Gemini upstream. If it is unset or empty, `GEMINI_API_BASE_URL`
is used instead. `--upstream-gemini <url>` takes priority over either
environment variable. Query parameters embedded in upstream base URLs are not
currently preserved. Standalone `serve` and `ui` modes use explicit flags.
Every `--upstream-*` value, and every base URL variable wrap mode reads, must
be an `http://` or `https://` URL with a host. A blank flag (an unset
`--upstream-local "$LOCAL_URL"`) or a malformed value such as `localhost:8080`
stops kvdiff before it listens (exit 1); an empty environment variable is
treated as unset.

Or run as a persistent local proxy for Antigravity, Cursor, IDE plugins, or local `llama.cpp`/vLLM:

```bash
# Cloud providers (Anthropic, OpenAI, Google Gemini / Antigravity)
npx @drod915/kvdiff serve --port 4318

# Local llama.cpp / vLLM KV-cache prefix reuse debugging
npx @drod915/kvdiff serve --port 4318 --upstream-local http://127.0.0.1:8080
```

Then point your client base URL:
- `ANTHROPIC_BASE_URL=http://127.0.0.1:4318`
- `OPENAI_BASE_URL=http://127.0.0.1:4318/v1`
- `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:4318`

### Share a report

Paste a session into a GitHub issue or post it as a page. Share reports are redacted by default.

```bash
# GitHub-flavoured Markdown on stdout (latest session, or pass a session id;
# a blank id, such as an unset "$SESSION_ID", is an error, never the latest session)
npx @drod915/kvdiff report --format md > kvdiff-report.md

# One self-contained HTML page (no scripts, fonts or remote requests), print-friendly
npx @drod915/kvdiff report run-1a2b3c4d --format html --out cache-report.html
```

- **Included:** provider, models, turn count, time span (the date to the day only), weighted cache hit rate, spend and dollars lost (or `price unknown`, never a fake $0; approximate figures carry `~` and the reason), and for each break the turn, plain-language kind, byte offset, JSON path, tokens re-read and cost. Incomplete generations (provider error, or generation unfinished: no completion evidence, such as a cut-off stream or a queued background acknowledgement) are counted, labelled and left out of the totals. Also heal notes, the pricing table date, the kvdiff version and a "Made with kvdiff" footer.
- **Left out:** prompt and response text, diff excerpts, request bodies, the session label and command, endpoints, hostnames, file paths (including the database path), API keys and headers. A model id that is not a recognised public model name prints as `local model` or `unlisted model`. JSON paths keep array indexes and known schema keys; any other key becomes `[…]` (`$.metadata["my key"]` → `$.metadata[…]`). A diagnosis kind the renderer does not know prints a generic sentence, never the stored summary.
- **Options:** `--out <file>` writes a file (HTML without `--out` goes to `./kvdiff-report-<session>.html`). An existing file is never overwritten without `--force`, and a failed write leaves the previous file intact. On macOS and Linux a new report file is created with mode `0600` (owner only) and `--force` keeps the permission bits of the file it replaces. Windows ignores these modes: the file gets the folder's inherited permissions (ACLs), also under `--force`. The report is written to a temporary file first and published in one atomic step: renamed over the target with `--force`, hard-linked without it. So a report file is either complete or absent, and kvdiff never deletes the destination. Where hard links are unavailable (FAT32, exFAT, some network shares) a new report cannot be published that way: Node has no rename that refuses to replace an existing file, and checking first and then renaming could overwrite a report written in between. There, without `--force`, the export is refused with `publish_unsupported` and nothing is written: pass `--force` (rename, replacing a file already at that path) or choose another `--out` location. An `--out` that names a folder (an existing one, or a path ending in a separator) is `write_failed` with `errno` `EISDIR`, and nothing is written. Other filesystem failures are `write_failed` with the `errno`. `--include-excerpts` adds the before/after excerpt at each break. **These excerpts are raw prompt text**, clipped to 400 characters but not scrubbed: the report, the CLI output and the receipt then say the report is not fully redacted, so read every excerpt before sharing. It is refused (`excerpts_unavailable`) for turns recorded with `--no-store-body`, which have no excerpts.
- **For scripts:** add `--json` to get a receipt `{"schemaVersion":2,"format","sessionId","path","bytes","redacted","excerpts","excerptsIncluded","excerptCount"}`, with `"redacted":true,"excerpts":"none"` by default and `"redacted":false,"excerpts":"raw"` with `--include-excerpts` (Markdown without `--out` adds `content`). Failures exit 1 with `{"error":{"code":...}}`, where the code is `session_not_found`, `output_exists`, `excerpts_unavailable`, `write_failed` (with `errno`) or `publish_unsupported`. `report --json` (schema v2) is unchanged; `--format json` is the same as `--json`.

---

## Local llama.cpp / vLLM

```bash
llama-server -m your-model.gguf --port 8080
npx @drod915/kvdiff serve --upstream-local http://127.0.0.1:8080
# then point your agent at OPENAI_BASE_URL=http://127.0.0.1:4318/v1
```

Local tokens cost $0, so kvdiff shows what a cache break costs you locally: how many cached tokens had to be read again and, from llama.cpp's own `timings`, how long that took. The serve log prints it per turn:

```text
[kvdiff] Turn #3 (local-openai/qwen3.5-9b) | Hit 0% | $0.0000 | re-read 1,521 tok (64 s) ⚠ TOOL_REORDER at $.tools[0].function.name (whole cache dropped: hybrid model?)
```

Measured on 2026-12-04 with kvdiff 0.1.2 in front of llama.cpp (LM Studio's CPU AVX2 build, one slot, temperature 0, 4 tools, about 2,700 prompt tokens for the 1.5B and 1,500 for the 9B). Token counts and times are llama.cpp's own `timings.cache_n` and `prompt_ms`:

| Model | Turn | Tokens reused | Prompt time | kvdiff says |
|---|---|---|---|---|
| Qwen2.5-Coder 1.5B (dense) | normal append | 2,717 of 2,737 | 0.35 s | `NONE`, 99% hit |
| Qwen2.5-Coder 1.5B (dense) | timestamp changed in system prompt | 22 of 2,755 | 23.2 s | `VOLATILE_SYSTEM` at `$.messages[0].content`, re-read 2,715 tok |
| Qwen2.5-Coder 1.5B (dense) | tools reordered | 2,411 of 2,793 | 3.6 s | `TOOL_REORDER` (partial hit), re-read 363 tok |
| Qwen2.5-Coder 1.5B (dense) | tools reordered, through `--heal` | 2,733 of 2,752 | 0.33 s | `NONE`, 99% hit |
| Qwen3.5 9B (hybrid) | normal append | 1,495 of 1,521 | 2.6 s | `NONE`, 98% hit |
| Qwen3.5 9B (hybrid) | tools reordered | **0** of 1,542 | **65.2 s** | `TOOL_REORDER`, whole cache dropped (hybrid note), re-read 1,521 tok (64 s) |
| Qwen3.5 9B (hybrid) | timestamp changed in system prompt | **0** of 1,583 | **66.1 s** | `VOLATILE_SYSTEM` at `$.messages[0].content`, re-read 1,563 tok (65 s) |
| Qwen3.5 9B (hybrid) | tools reordered, through `--heal` | 1,517 of 1,542 | 1.8 s | `NONE`, 98% hit |

What the numbers say:

- **Dense models** keep the cache up to the first changed token, so a change late in the prompt only costs what follows it.
- **Hybrid-attention models** (Qwen 3.5; Qwen 4 is reported to use the same design, not measured here) lose the whole cache on any change: 0 tokens reused and 65 s for a turn that takes 2.6 s when the cache holds. kvdiff says so in the diagnosis when a local turn reuses 0 tokens after a change well into the prompt. Newer llama.cpp builds with context checkpoints may soften this.
- **Keep timestamps, UUIDs and other per-turn state out of the system prompt.** Put them in the latest user message instead.
- **Use `--heal`** if your agent's tool list can come back in a different order (MCP servers reconnecting). It sorts tools deterministically before the request reaches llama.cpp.
- **There is no TTL locally.** A miss after a pause means the KV slot was reused or evicted; kvdiff reports `SLOT_EVICTED` instead of `TTL_EXPIRED`.
- **vLLM** reports cached tokens in `usage.prompt_tokens_details.cached_tokens` when started with `--enable-prompt-tokens-details`, and no prompt timings, so kvdiff shows re-read tokens without seconds. The vLLM path was not part of this live test.

## What `kvdiff` Catches

kvdiff compares the cache-relevant parts of each request in the order the provider renders them (Anthropic: tools, system, messages; OpenAI and llama.cpp chat: system message, tools, conversation; Gemini: systemInstruction, tools, contents), so the JSON key order your SDK uses does not hide a break. A turn that re-reads more than a small margin of the previous prompt is flagged even when most of the cache survived.


| Break Kind | What Happened on the Wire | Fix |
|---|---|---|
| `TOOL_REORDER` | MCP servers reconnected or registered tools in non-deterministic order | Pass `--heal` to reorder `tools[]` (and Gemini `functionDeclarations[]`) by name, losslessly |
| `TOOL_MUTATED` | A dynamic tool description or schema field changed mid-session | Pin static tool descriptions outside the cached prefix |
| `VOLATILE_SYSTEM` | A timestamp, UUID, or mutable status string landed inside `$.system` / `$.systemInstruction` | Move dynamic metadata into the trailing user turn |
| `HISTORY_MUTATED` | An earlier message was edited in place, or the tail was dropped (rewind) | Append new turns instead of rewriting old ones |
| `COMPACTED` | The agent compacted its context (Claude Code `/compact` or auto-compact, Codex, Gemini CLI): earlier messages were replaced by the agent's summary while tools and system prompt stayed identical, and the token counts prove the unchanged part was read from cache. Shows messages before → after, tokens still cached, tokens not cached and the one-time cost. Without that proof the turn keeps its own kind and carries a "possible compaction" note | Expected once per compaction, not a break. Keep the system prompt and tools byte-stable so they stay cached across it; on Anthropic put a `cache_control` breakpoint at the end of the system prompt. Only repeated misses after a compaction need fixing |
| `TTL_EXPIRED` | Bytes matched 100%, but the provider's cache lifetime passed (Anthropic 5m, or 1h with `ttl: "1h"`; OpenAI 5m, or 24h with `prompt_cache_retention`) | Keep interactive sessions warm or opt into extended TTL |
| `LOOKBACK_MISS` | Anthropic: bytes matched but less of the prompt was read from cache than before | Put a `cache_control` breakpoint on the last message (lookback is 20 blocks) |
| `SLOT_EVICTED` | Local server: bytes matched but almost nothing was reused (local servers have no TTL) | Another request took the KV slot; pin `id_slot` or add `--parallel` slots |
| `MODEL_CHANGED` | Model name switched mid-session | Keep one model per cache prefix |
| `PREFIX_TOO_SHORT` | Prompt, or on Claude the one before it, fell under the provider's minimum cacheable length: OpenAI `1,024` tokens, Gemini `1,024`/`2,048`, Claude `512` to `4,096` depending on the model | Expected until the cacheable prefix reaches the minimum |

A compaction is recognised from the request: the history got shorter, most of the earlier turn's messages are gone, tools and system prompt are byte-identical (apart from Claude Code's billing line in front of the system prompt, which follows the first message), and the first message is the agent's own summary, alone in that message (it opens with Claude Code's, Codex's or Gemini CLI's continuation wording, or is a Responses `compaction` item). An in-place edit or a rewind stays `HISTORY_MUTATED`. It is confirmed as `COMPACTED` only when two more things hold: the request carries a Claude Code session identity, which links it to the turn it compacted, and the cache reads reach an upper bound of the unchanged part's size, which together with the new messages' size must be able to hold the measured prompt. Token counts say how many prompt tokens were read from cache, not where the read ended, so real prompts rarely allow that proof. Most compactions are therefore reported as a **possible compaction**: a turn whose loss is not measured, shown as unknown and never as $0 (a loss on the unchanged part, if there was one, cannot be proven from the counts). kvdiff counts no loss on a compaction, confirmed or possible. OpenAI/Codex, Gemini and local compactions are never confirmed, and a compaction in another form (tools or system prompt changed in the same request, a summary that shares its message with other content) is not recognised at all. A compacted turn still counts in the weighted hit rate with its real cache reads. The [FAQ](./docs/faq.md#why-does-my-cache-miss-after-compaction) has the details and the limits.

**CI gates (wrap mode):** `--fail-on-break` exits 2 on any break but ignores `COMPACTED`, because a compaction is expected. Add `--fail-on-compaction` to fail when kvdiff recognises a compaction, confirmed or not: it exits 2 on a confirmed compaction and on a possible one whose request is the agent's own compaction (only the link to the earlier turn or the cache accounting is unproven), and 3 (insufficient data) when a turn is only shaped like a compaction or is a compaction candidate kvdiff could not judge (the earlier turn's body was gone, for example). A compaction kvdiff does not recognise (see above) does not fail it. Add `--min-hit-rate <pct>` to catch repeated misses. See also the [FAQ](./docs/faq.md).

---

## Honest Comparison

**You may not need kvdiff.** Providers and editors now explain many cache misses themselves. Try what you already have first (checked 2026-12-22). The two API diagnostics are opt-in: the caller must send the previous response's ID with each request.

| Built in | What it tells you | What it leaves out |
|---|---|---|
| [Anthropic cache diagnostics](https://platform.claude.com/docs/en/build-with-claude/cache-diagnostics) | Whether the model, system prompt, tools or messages changed first, and about how many tokens missed | Which tool, message or text changed; dollars |
| [OpenAI prompt cache diagnostics](https://developers.openai.com/api/docs/guides/prompt-caching/diagnostics) (Responses API, GPT-5.6 and later) | One of nine reasons, and about how many tokens missed | Which tool, message or text changed; dollars |
| [Claude Code `/usage`](https://code.claude.com/docs/en/prompt-caching) | Hit ratio, miss count and, when known, the likely cause of the last miss | The text that changed; dollars per miss |
| [VS Code Cache Explorer](https://code.visualstudio.com/docs/agents/agent-troubleshooting/cache-explorer) | A side-by-side text diff of consecutive requests in a VS Code chat session | Dollars; requests made outside VS Code chat |

Other open-source tools work on the same problem:

| Feature | `kvdiff` | [`cachetap`](https://github.com/lu666by/cachetap) | [`cachebreak`](https://github.com/Prime-agentai/cachebreak) | [`claude-code-cache-fix`](https://github.com/cnighswonger/claude-code-cache-fix) |
|---|---|---|---|---|
| **How it works** | Local proxy, plus an offline log audit | Local proxy | Reads Claude Code transcripts, no proxy | Local proxy |
| **Covers** | Anthropic, OpenAI, Gemini (native API), `llama.cpp`/vLLM | Anthropic, OpenAI, OpenAI-compatible local servers | Claude Code | Claude Code |
| **Shows what changed** | Byte offset, JSON path and excerpt | Block path, character offset and text diff | System block (first differing characters), tool names, message number, parameter or model | Opt-in prefix diff (`CACHE_FIX_PREFIXDIFF=1`) |
| **Estimates the cost of each miss** | Yes, when usage and price are known | Yes | Yes | Not documented |
| **CI gate** | Yes | Yes | Yes | Not documented |
| **Fixes requests** | Opt-in tool order, OpenAI cache key and clock lines; **not for Claude Code yet** | No | No | **Yes, for Claude Code** |

**Use kvdiff when** you build an agent or MCP server and want the exact byte and JSON path, when you use Gemini's native API, or when you want opt-in tool-order fixes for an agent other than Claude Code. **Use something else when** `/usage` already answers your question, when `cachetap` covers your providers and its block path, character offset and text diff are enough, or when you want Claude Code's requests repaired: `claude-code-cache-fix` is built to do that and kvdiff doesn't yet.

Usage trackers and observability platforms answer different questions:

| Feature | `kvdiff` | `ccusage` / `codexbar` | [`ContextSpy`](https://github.com/RimantasZ/contextspy) | Langfuse / Phoenix |
|---|---|---|---|---|
| **Install & Infra** | 1 cmd (`npx`), built-in `node:sqlite` | 1 cmd (`npx`/binary) | Homebrew, PyPI or binary | Langfuse: Docker + Postgres/ClickHouse; Phoenix: `pip`, SQLite or PostgreSQL |
| **Wire-level UTF-8 byte LCP + JSONPath diff** | **Yes** | No (reads post-hoc logs) | No (blocks added, removed or replaced) | No |
| **Opt-in live prefix healing (`--heal`)** | **Yes** | No | No | No |
| **Multi-provider (Anthropic + OpenAI + Gemini/Antigravity + `llama.cpp`)** | **Yes** | Yes (usage totals) | Anthropic, OpenAI, Azure OpenAI and local servers | Yes |
| **Zero-mutation default passthrough** | **Yes** (OAuth/beta headers intact) | N/A (offline log reader) | Yes | SDK instrumentation |
| **Where competitors win** | - | Zero proxy setup; great historical billing totals across past months | High-level token breakdown visualizations | Production team evals, prompt versioning, multi-user cloud traces |

---

## Architecture

```mermaid
flowchart LR
    Agent["Coding Agent / IDE\n(Claude Code · Codex · Antigravity · Gemini · llama.cpp)"] -->|"HTTP (127.0.0.1:4318)"| Proxy["kvdiff Proxy\nZero-mutation default\n(opt-in --heal)"]
    Proxy -->|"Immediate chunked SSE flush"| Upstream["Upstream Provider\nAnthropic · OpenAI · Gemini · Local"]
    Proxy -.->|"Non-blocking SSE tee"| Engine["UTF-8 Byte LCP +\nJSONPath Mapper +\nBreak Classifier"]
    Engine --> DB[("~/.kvdiff/kvdiff.db\nNode 24 node:sqlite WAL")]
    DB --> UI["Localhost Waterfall UI\n127.0.0.1:4318"]
```

### Session API access

The UI and its data API (`/__kvdiff/api/sessions`, `/__kvdiff/api/sessions/<id>/turns`, `/__kvdiff/api/events`) are protected by an access token generated fresh on every launch (32 random bytes, base64url), in the same way Jupyter protects its notebook server.

- **Browser:** on a terminal, `kvdiff serve`, `kvdiff ui`, `kvdiff --demo` and wrap mode (on stderr) print `http://127.0.0.1:<port>/?token=<token>`. Opening it sets an `HttpOnly; SameSite=Strict; Path=/__kvdiff/api` cookie (named `kvdiff_token_<port>`) and redirects to `/`, so the token leaves the address bar. Browsers do not separate cookies by port, so the cookie is limited to the session API's path: requests to other paths on the same host name, such as a dev server on another port, do not carry it. A server on another port that is asked for a path under `/__kvdiff/api` on that host name still receives it, because a cookie cannot be tied to a port: while kvdiff runs, open pages from local servers you do not trust in another browser profile. The token ends with the kvdiff process. A page opened without the link shows "This page needs the link kvdiff printed when it started."
- **Captured output (CI, pipes, files):** when stdout (or stderr, for wrap mode) is not a terminal, kvdiff never prints the token. It prints the plain address and the token file path instead, so retained job logs hold no live credential.
- **Scripts and agents:** every instance, including wrap mode, writes its token to `~/.kvdiff/ui-token-<port>` (or `$KVDIFF_HOME/ui-token-<port>`; `ui-token-<host>-<port>` when `--host` is not 127.0.0.1, so listeners sharing a port on different addresses keep separate files), readable only by your user (mode 0600 on macOS and Linux; on Windows it sits in your user profile). Send it as `Authorization: Bearer <token>`. Each instance removes only its own file on a clean shutdown (Ctrl+C), so concurrent instances never remove each other's. `~/.kvdiff/ui-token` additionally holds the most recently started instance's token and is removed only by that instance.
- **Errors:** a missing or wrong token gets HTTP 401 with `{"error":{"code":"unauthorized","message":"..."}}`. A wrong `Host` or `Origin` (anything but the bound address and port, plus `localhost`, `127.0.0.1` and `[::1]` on loopback binds) gets HTTP 403 `{"error":"forbidden_host"}`, also on non-loopback binds. When a browser sends `Origin`, it must equal the requested address exactly (same scheme, host and port), so `http://localhost:4318` cannot read `127.0.0.1:4318`. Recovery for both: open, or read the token from, the link and file of the instance you are talking to; restarting prints a new token and invalidates the old one.
- **Not gated:** the static UI files (`/`, `/assets/*`) contain no session data and stay public. Proxy traffic from your agent to the providers is never asked for this token. kvdiff's own credentials never travel upstream: the `kvdiff_token_*` cookies and an `Authorization: Bearer` holding the UI token are removed before forwarding, while provider keys (`x-api-key`, `x-goog-api-key`, any other `Authorization`) and other cookies pass through unchanged.

### Safety & Privacy Guarantees
- **100% Local:** Binds to `127.0.0.1` by default. Stores traffic only in `~/.kvdiff/kvdiff.db`. Zero telemetry, zero cloud accounts.
- **Strict Zero-Mutation Default:** Without `--heal`, `kvdiff` forwards your exact raw request bytes and every non-hop-by-hop header (`Authorization`, `x-api-key`, `x-goog-api-key`, `anthropic-beta`, `openai-beta`) unmodified.
- **Privacy mode (`--no-store-body`):** no request text is written to SQLite or sent over the session API, SSE or `report --json`. Raw bodies live only in memory (the last 32, to diff the next turn), and the diagnosis excerpts (`prevSnippet`, `currSnippet`) are dropped before the turn is saved; the UI shows "Excerpt hidden (privacy mode)" and the diagnosis carries `"excerptRedacted":"privacy"`. What remains per turn: session id, turn index, timestamp, provider, endpoint path (no query string), model, HTTP status, latency, token counts, cost estimate, `--heal` change notes, the break kind, byte offset, JSON path (for example `$.system` or `$.tools[3].name`; object keys in the path come from the request's JSON structure), the generated summary and the baseline turn index. Session labels are the executable name plus a 4-character run id, such as `claude #3c4d`, never arguments (see below).
- **Wrapped commands and upstream URLs:** `kvdiff -- claude -p "..."` labels the session `claude`: the executable's base name only, never its directory or argument values, in SQLite, the session API, SSE and console output (the console says how many arguments were not shown). Errors and logs name an upstream as its provider label and origin (`openai upstream https://gw.example.com:8443`), without userinfo, path or query string. Sessions recorded by earlier versions keep the labels they were saved with; `kvdiff prune` removes them.
- **Pruning:** `kvdiff prune --bodies-only` also clears every diagnosis excerpt cut from a body that is no longer stored (its own turn's or its baseline turn's), marks them `"excerptRedacted":"pruned"`, reports `excerptsCleared`, and VACUUMs so the freed pages are gone from the file. It also scrubs excerpts that versions before 0.2 kept in privacy-mode rows.
- **Known limitation, Responses API lineage:** a continuation (`previous_response_id`) whose parent is still being recorded 5 seconds after the continuation arrived is recorded without that parent as its baseline; kvdiff logs a warning when this happens.
- **Zero-Buffering SSE:** Streaming responses flush downstream chunk-by-chunk as they arrive from upstream.
- **Lossless `--heal` Invariant:** `--heal` reorders whole tool definitions (`tools[]`, Gemini `functionDeclarations[]`) by name by moving their original bytes. It never re-serializes the request: schema key order, numbers such as `1.0`, `1e2` or integers beyond 2^53, string escapes and whitespace are forwarded exactly as sent, and requests with nothing to reorder are forwarded byte-for-byte. Each Anthropic `cache_control` breakpoint stays on the last tool position of its segment. It **never** reorders `messages[]`, `contents[]`, `parts[]`, `content[]`, `input[]`, or JSON Schema `enum[]`.
- **What `--heal` leaves alone:** a request is changed only when kvdiff can read every part of it and each part is one its provider's request format defines (a member kvdiff does not know, or one that adds prompt text it cannot see, such as Gemini `cachedContent` or a Responses `prompt`, counts as unreadable). Anything else is forwarded as sent, the turn says why, and the exit summary counts those requests (`Heal: 0 of 12 requests changed; 12 forwarded as sent, not healed (...)`). Claude Code 2.1.332 sends a system message inside `messages` on every request, a form kvdiff does not heal, so with it `--heal` currently changes nothing. On Claude models that check thinking blocks against their prompt (Fable 5.2 and Mythos, possibly the 5.5 models), keep `--heal` on for a whole conversation or leave it off: when the tools of some requests are sorted and those of others are not, the provider refuses the request. `--heal-timestamps` pins a clock only where that keeps a cache prefix: against an earlier request of the same conversation (a different Responses `conversation` is another conversation), on the same model, and on Anthropic only while the tools, which come before the system prompt, are byte for byte the ones the earlier request forwarded (a moved `cache_control` breakpoint aside). See Known limitations in the [changelog](./CHANGELOG.md).

## Roadmap

What 0.2.1 doesn't do yet, and what comes next. The order can change: [open an issue](https://github.com/flipcyde101/kvdiff/issues) to argue for something.

**Next**

- **`--heal` for Claude Code.** Claude Code sends a system message inside `messages`, which `--heal` doesn't handle yet. Until it does, kvdiff forwards Claude Code's requests unchanged and says so at exit. Measuring and diagnosing Claude Code sessions already works.
- **Gemini's OpenAI-compatible API** (`/v1beta/openai/...`). kvdiff forwards those requests but doesn't record them yet. Point the client at Gemini's own API to measure it today.

**Later**

- **Tool sorting that is safe for thinking models across a whole conversation.** Claude models check thinking blocks against the tool list that produced them. So kvdiff will sort only conversations it has sorted from their first turn.
- **A per-launch host name for the inspector** (such as `k-<random>.localhost`). Browsers keep cookies per host name, so the UI's session cookie could then never reach another local server.
- **Stronger compaction proof.** Most compactions are reported as possible compactions today, and Codex, Gemini and local-model compactions are never confirmed. kvdiff counts no loss it can't prove. Better evidence from the providers should let it confirm more, and recognise the Agent SDK's compaction format too.
- **Partial cache loss on compactions.** kvdiff counts no loss on a compaction today: a possible compaction's loss is shown as not measured. Once providers report enough to prove which part of a compacted prompt missed the cache, kvdiff can measure that partial loss.

---

## Development

```bash
git clone https://github.com/flipcyde101/kvdiff.git
cd kvdiff
npm install
npm run typecheck
npm run build
npm test
```

Found a cache-break pattern or provider edge case? Open an issue at [github.com/flipcyde101/kvdiff/issues](https://github.com/flipcyde101/kvdiff/issues).

## Changelog

See [CHANGELOG.md](./CHANGELOG.md).

## License

[MIT](./LICENSE)
