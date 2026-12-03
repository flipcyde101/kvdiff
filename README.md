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

Prompt caching can cut the input cost of a long agent session sharply (cached input is billed at a fraction of the normal rate), but only while the start of every request stays byte-for-byte identical. One reordered tool definition or one timestamp in the system prompt silently drops you back to full price, and the provider only tells you that the cache missed, not why.

kvdiff sits between your agent and the provider as a local proxy, compares each request with the previous one byte by byte, and tells you the exact byte offset and JSON path where the cached prefix broke, what kind of break it was, and what it cost.

---

## See a Prompt-Cache Bust in 5 Seconds (Zero API Keys Required)

```bash
npx @drod915/kvdiff --demo
```

Opens `http://127.0.0.1:4318` with two simulated sessions. The cache hit rates and dollar amounts are illustrative figures from the demo fixture. Actual cache reuse depends on the provider and whether the matching prefix is still warm.

1. **Claude Code + 15 MCP Tools (16 turns):** The first request starts at 0% in the simulation, followed by turns with a seeded 94% cache hit rate. On **Turn 14**, a simulated `mcp-github` reconnect changes the tool order. `kvdiff` highlights the differing byte and shows an estimated cost from the fixture. **Turn 15** illustrates `--heal` restoring tool order and displays a seeded 97% cache hit rate.
2. **Antigravity / Gemini 2.5 Pro (5 turns):** Catches a volatile timestamp injected into `$.systemInstruction.parts[0].text` on Turn 4.


> Record the demo in a terminal with `vhs demo/kvdiff.tape`.

### What the demo records (checked on the v0.1.0 line)

With the demo running you can read the same data the UI shows from the local API:

```bash
curl -s http://127.0.0.1:4318/__kvdiff/api/sessions/demo-claude-mcp/turns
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

Needs Node 24 or newer (kvdiff uses the built-in `node:sqlite`, so there are no native addons to compile). Traffic is stored locally in `~/.kvdiff/kvdiff.db`; pass `--db <path>` to put it somewhere else.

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

# Opt-in deterministic tool-schema healing
npx @drod915/kvdiff --heal -- claude
```

In wrap mode, the host and path of an existing `GOOGLE_GEMINI_BASE_URL` are
used for the Gemini upstream. If it is unset or empty, `GEMINI_API_BASE_URL`
is used instead. `--upstream-gemini <url>` takes priority over either
environment variable. Query parameters embedded in upstream base URLs are not
currently preserved. Standalone `serve` and `ui` modes use explicit flags.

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

---

## What `kvdiff` Catches

| Break Kind | What Happened on the Wire | Fix |
|---|---|---|
| `TOOL_REORDER` | MCP servers reconnected or registered tools in non-deterministic order | Pass `--heal` to sort `tools[]` (and Gemini `functionDeclarations[]`) deterministically |
| `TOOL_MUTATED` | A dynamic tool description or schema field changed mid-session | Pin static tool descriptions outside the cached prefix |
| `VOLATILE_SYSTEM` | A timestamp, UUID, or mutable status string landed inside `$.system` / `$.systemInstruction` | Move dynamic metadata into the trailing user turn |
| `TTL_EXPIRED` | Bytes matched 100%, but `>5m` elapsed between turns | Keep interactive sessions warm or opt into extended TTL |
| `MODEL_CHANGED` | Model name switched mid-session | Keep one model per cache prefix |
| `PREFIX_TOO_SHORT` | Prompt fell under OpenAI (`1,024`) or Gemini (`1,024`/`2,048`) implicit-cache floor | Expected until context grows past threshold |

---

## Honest Comparison

| Feature | `kvdiff` | `ccusage` / `codexbar` | `ContextSpy` | Langfuse / Phoenix |
|---|---|---|---|---|
| **Install & Infra** | 1 cmd (`npx`), built-in `node:sqlite` | 1 cmd (`npx`/binary) | 1 cmd (`npx`) | Docker + Postgres/ClickHouse |
| **Wire-level UTF-8 byte LCP + JSONPath diff** | **Yes** | No (reads post-hoc logs) | No (token category pies) | No |
| **Opt-in live prefix healing (`--heal`)** | **Yes** | No | No | No |
| **Multi-provider (Anthropic + OpenAI + Gemini/Antigravity + `llama.cpp`)** | **Yes** | Single-provider focus | Anthropic/OpenAI | Yes |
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

### Safety & Privacy Guarantees
- **100% Local:** Binds to `127.0.0.1` by default. Stores traffic only in `~/.kvdiff/kvdiff.db`. Zero telemetry, zero cloud accounts.
- **Strict Zero-Mutation Default:** Without `--heal`, `kvdiff` forwards your exact raw request bytes and every non-hop-by-hop header (`Authorization`, `x-api-key`, `x-goog-api-key`, `anthropic-beta`, `openai-beta`) unmodified.
- **Zero-Buffering SSE:** Streaming responses flush downstream chunk-by-chunk as they arrive from upstream.
- **Safe `--heal` Invariant:** `--heal` sorts tools and tool-definition keys, normalizes JSON formatting, and keeps the trailing Anthropic cache breakpoint on the final tool after sorting. It **never** reorders `messages[]`, `contents[]`, `parts[]`, `content[]`, `input[]`, or JSON Schema `enum[]`.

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
