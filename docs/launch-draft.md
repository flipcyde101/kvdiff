# Launch post draft (not sent)

Status: DRAFT. Nothing here has been posted. Posting needs the owner's approval.

## Channel 1: Hacker News (Show HN)

**Title:** Show HN: Kvdiff - find the exact byte that broke your LLM prompt cache

**Body:**

Prompt caching only works while the start of each request is byte-identical to the last one. When it breaks, the provider tells you the cache missed and nothing else. In agent sessions with a lot of MCP tools, I kept paying full price for turns that should have been cached and could not see why.

kvdiff is a local proxy you put in front of Claude Code, Codex, Gemini CLI or a local llama.cpp server (`npx @drod915/kvdiff -- claude`). It diffs each request against the previous one at the byte level, maps the first differing byte to a JSON path, and classifies the break: tools reordered, a tool description changed, a timestamp in the system prompt, TTL expired, model switched.

By default it forwards your bytes and headers untouched. There is an opt-in `--heal` flag that sorts tool definitions so a reconnecting MCP server stops reshuffling your prefix.

Everything stays on your machine: it binds to 127.0.0.1 and stores traffic in a local SQLite file. No account and no telemetry.

`npx @drod915/kvdiff --demo` shows it on a seeded session with no API keys. The demo numbers are from a fixture, not a real bill.

Where other tools are better: ccusage is simpler if you only want historical totals, and Langfuse or Phoenix are the right choice for team-wide tracing and evals.

Repo: https://github.com/flipcyde101/kvdiff (MIT)

## Channel 2: r/ClaudeAI or r/LocalLLaMA (short form)

**Title:** A local proxy that shows which byte broke your prompt cache

First three paragraphs above plus the repo link. For r/LocalLLaMA, lead with the `--upstream-local` KV-cache prefix reuse use case.

## Channel 3: LinkedIn (portfolio angle)

A cache miss on a long agent session can cost several times what the same turn costs when the cache hits, and the provider will not tell you why it missed. kvdiff finds the exact byte and JSON path where the prefix changed. Local only, open source, MIT: https://github.com/flipcyde101/kvdiff

## Before posting

- Merge the release-polish PR and publish the fixes that are on `main` (0.1.1), so the post points at a version that includes the wrap-mode fixes.
- Thank @blucca in the release notes for #6.
- Be available for a few hours after posting to answer comments.
