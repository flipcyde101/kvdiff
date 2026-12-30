# Launch post draft for 0.2.2 (not sent)

Status: DRAFT. Nothing here has been posted. Posting needs the owner's approval. Facts checked on December 30, 2026 against the 0.2.2 docs, changelog and npm package.

## Channel 1: Hacker News (Show HN)

Hacker News asks people not to post generated or AI-edited text, so the owner writes this one by hand. These are facts to write from, in the order of the 0.1.1 draft, not text to paste.

**Title:** starts with "Show HN: Kvdiff". Say it finds the first byte that changed. "The byte that broke your cache" goes further than the docs, which say a byte difference alone can't prove why a provider missed.

1. **The problem:** caching works only while the start of each request stays byte-identical. By default the provider reports token counts. Anthropic and OpenAI now have opt-in diagnostics that name the part that changed, and Claude Code `/usage` often gives a likely cause. None of them shows the exact text.
2. **What it does:** a local proxy for Claude Code, Codex, Gemini CLI, llama.cpp or vLLM. It compares each request with the one before, gives the first changed byte and its JSON path, and names one of ten kinds of break.
3. **New since 0.1.1:** a browser demo, a check that fails a CI run when the cache breaks, an offline audit of Claude Code and Codex logs, redacted reports to share, and context compaction shown as its own kind.
4. **`--heal`:** off by default. It sorts tool definitions, and it does not change Claude Code's requests yet. The 0.1.1 draft didn't say so.
5. **Privacy:** by default it listens on 127.0.0.1 and keeps traffic in a local SQLite file. No account, no telemetry. `--no-store-body` keeps prompt text off disk.
6. **One measured result:** Qwen3.5 9B with llama.cpp on a CPU. With the tools reordered it reused 0 of 1,542 prompt tokens and took 65.2 s, against 2.6 s for a normal turn. With `--heal` it took 1.8 s. Measured December 4 with kvdiff 0.1.2, one model and one CPU setup.
7. **How to try it:** https://flipcyde101.github.io/kvdiff/ in a browser, or `npx @drod915/kvdiff --demo` with Node 24 or newer. Neither needs an API key. The demo's hit rates and costs are simulated.
8. **Where other tools are better:** `/usage` if it already answers the question, claude-code-cache-fix to repair Claude Code's requests, ccusage for historical totals, Langfuse or Phoenix for team tracing and evals.

Repo: https://github.com/flipcyde101/kvdiff (MIT)

## Channel 2: r/ClaudeAI or r/LocalLLaMA (short form)

Also written by the owner. Check each subreddit's sidebar first, and use its showcase thread if kvdiff was posted there before. Facts 1, 2 and 7 plus the repo link are enough. For r/LocalLLaMA, lead with fact 6 and `--upstream-local`. For r/ClaudeAI, include the limit in fact 4.

## Channel 3: LinkedIn (portfolio angle)

A cache miss on a long agent session can cost several times what the same turn costs when the cache hits. Provider tools can now tell you which part of the request changed, but not the exact text. kvdiff compares each request with the one before and finds the first byte and JSON path that changed. Try it in your browser with no API key, or add it to CI to catch a break before it ships. Runs locally, open source, MIT: https://github.com/flipcyde101/kvdiff

## Before posting

- Confirm the 65.2 s and 2.6 s times against the original test report.
- Be available for a few hours after posting to answer comments.
