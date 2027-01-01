<p align="center">
  <a href="https://flipcyde101.github.io/kvdiff/#lab"><img src="https://raw.githubusercontent.com/flipcyde101/kvdiff/main/docs/images/first-byte.webp" width="100%" alt="kvdiff by CydeWork Labs. Find the first changed byte."></a>
</p>

**[Try the interactive demo](https://flipcyde101.github.io/kvdiff/#lab)** · Swap two tools in a sample request. Find the first changed byte and its JSON path, then sort the tools and compare again. The example runs in your browser without an API key.

kvdiff compares AI requests locally so you can catch prompt changes in CI. It measures byte differences and shows cache usage when a provider reports it. A change can suggest why a cache hit disappeared. Confirm the cause with provider data and treat costs as estimates.

<p align="center">
  <a href="https://www.npmjs.com/package/@drod915/kvdiff"><img src="https://img.shields.io/npm/v/%40drod915%2Fkvdiff?label=npm&color=ff4b30" alt="npm version"></a>
  <a href="https://github.com/flipcyde101/kvdiff/actions/workflows/ci.yml"><img src="https://github.com/flipcyde101/kvdiff/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="https://github.com/flipcyde101/kvdiff/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-e6e6e8" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-24%2B-e6e6e8" alt="Node 24 or newer"></a>
</p>

<p align="center">
  <a href="https://github.com/flipcyde101/kvdiff#audit-a-session-offline">Audit a log</a> &nbsp;·&nbsp;
  <a href="https://github.com/flipcyde101/kvdiff#reproduce-a-ci-failure-without-an-api-key">Test in CI</a> &nbsp;·&nbsp;
  <a href="https://github.com/flipcyde101/kvdiff#local-proxy-overhead"><b>Proxy overhead</b></a> &nbsp;·&nbsp;
  <a href="https://github.com/flipcyde101/kvdiff/blob/main/docs/guide.md"><b>Guide</b></a> &nbsp;·&nbsp;
  <a href="https://github.com/flipcyde101/kvdiff/blob/main/docs/faq.md"><b>FAQ</b></a>
</p>

## See it in under a minute

| [![Same tools, new order](https://raw.githubusercontent.com/flipcyde101/kvdiff/38026b8bb24cf604c2dd03f338f37bb391123426/docs/images/reorder.webp)](https://flipcyde101.github.io/kvdiff/#reorder) | [![Where did the hit go?](https://raw.githubusercontent.com/flipcyde101/kvdiff/38026b8bb24cf604c2dd03f338f37bb391123426/docs/images/audit.webp)](https://flipcyde101.github.io/kvdiff/#audit) |
| --- | --- |
| **[Catch a tool reorder · 28s](https://flipcyde101.github.io/kvdiff/#reorder)** | **[Read a cache audit · 25s](https://flipcyde101.github.io/kvdiff/#audit)** |
| A mock provider receives the same tools in a different order. See the CI check fail at byte 66, then pass with sorting enabled. | A synthetic session drops from 20,000 cached tokens to zero in 30 seconds. Learn what to investigate next. |

Both films include English captions and transcripts. For a longer walkthrough, [watch the original six-minute explainer](https://youtu.be/lbXAKDCFzos).

## Run it locally

With Node 24 or newer, launch the built-in Claude and Gemini samples. No API key required.

```bash
npx @drod915/kvdiff --demo
```

To inspect your own agent, wrap its usual command. This sends live requests to your configured provider. Usage charges may apply.

```bash
npx @drod915/kvdiff --no-store-body -- claude
```

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/flipcyde101/kvdiff/38026b8bb24cf604c2dd03f338f37bb391123426/docs/images/inspector-phone.png">
    <img src="https://raw.githubusercontent.com/flipcyde101/kvdiff/38026b8bb24cf604c2dd03f338f37bb391123426/docs/images/inspector.png" width="100%" alt="The kvdiff inspector on turn 14: tool order changed at $.tools[9].name, byte 1,670. Cache hit 0%, 109,200 tokens re-read, $0.3767 lost. The text before and after the change is shown.">
  </picture>
  <br>
  <sub>The local inspector with the simulated session from <code>--demo</code>. Its hit rates and costs are illustrative.</sub>
</p>

## What one reordered tool list costs

| Qwen3.5 9B, llama.cpp on CPU | Tokens reused | Prompt time |
|---|---|---|
| Normal turn | 1,495 of 1,521 | 2.6 s |
| **Tools reordered** | **0 of 1,542** | **65.2 s** |
| Tools reordered, with `--heal` | 1,517 of 1,542 | 1.8 s |

<sub>Measured December 4, 2026 with kvdiff 0.1.2. This run used one model and one CPU configuration. Reuse depends on the backend and workload. <a href="https://github.com/flipcyde101/kvdiff/blob/main/docs/guide.md#local-llamacpp--vllm">All eight measurements</a>.</sub>

`--heal` sorts tool definitions before the request leaves your machine. It doesn't change Claude Code's requests yet; finding and pricing their breaks works today.

## Local proxy overhead

**Median added latency was 0.55–0.90 ms per request** with `kvdiff serve --upstream-local` v0.2.1. It didn't rise steadily as the log grew. At 50,000 turns the median was **0.77 ms**, but the largest paired delay reached **27.80 ms**.

Each timing cell shows **median / p95 / max in milliseconds** across 100 pairs. Δ is proxy minus direct within each pair. The last column shows the median Δ for each 50-pair run.

| Starting turns by run | Store bytes at first start | Direct | Proxy | Paired Δ | Run 1 / 2 median Δ |
|---|---:|---:|---:|---:|---:|
| 0 / 50 | 131,656 | 6.12 / 6.77 / 6.98 | 7.01 / 7.77 / 16.43 | 0.90 / 1.69 / 9.86 | 0.90 / 0.91 |
| 1,000 / 1,050 | 5,557,992 | 7.03 / 7.81 / 8.56 | 7.86 / 9.19 / 9.70 | 0.81 / 2.09 / 2.50 | 0.79 / 0.81 |
| 10,000 / 10,050 | 18,317,152 | 6.19 / 6.96 / 7.49 | 6.76 / 7.44 / 22.03 | 0.55 / 1.29 / 15.47 | 0.42 / 0.56 |
| 50,000 / 50,050 | 75,526,128 | 7.35 / 8.85 / 11.20 | 8.13 / 9.32 / 35.30 | 0.77 / 2.10 / 27.80 | 0.64 / 0.90 |

One Windows laptop, RTX 3050 Laptop GPU, llama.cpp and Qwen2.5-0.5B-Instruct Q4_K_M. We repeated a cached prompt with no tools and one output token in a single session. Streaming, longer prompts and concurrent clients may behave differently.

[Reproduce the test](https://github.com/flipcyde101/kvdiff/tree/main/benchmarks/local-proxy) · [Inspect all 400 pairs](https://github.com/flipcyde101/kvdiff/blob/main/benchmarks/local-proxy/pairs.csv)

## What it catches

| Break | What happened |
|---|---|
| `TOOL_REORDER` | MCP servers came back in a different order |
| `VOLATILE_SYSTEM` | A timestamp or ID landed in the system prompt |
| `TOOL_MUTATED` | A tool description or schema changed mid-session |
| `HISTORY_MUTATED` | An earlier message was edited or dropped |
| `TTL_EXPIRED` | The timing and matching prefix suggest that a cache entry expired |

[All ten kinds, each with its fix](https://github.com/flipcyde101/kvdiff/blob/main/docs/guide.md#what-kvdiff-catches)

## Do you need it?

Claude Code `/usage`, VS Code and the Anthropic and OpenAI APIs explain many cache misses. Use kvdiff when you need the exact byte and JSON path, a cost estimate or a repeatable check across providers. A byte difference alone cannot establish the cause of a provider miss. [Compare the available tools](https://github.com/flipcyde101/kvdiff/blob/main/docs/guide.md#honest-comparison).

## It stays on your machine

- Listens on `127.0.0.1` and stores sessions in `~/.kvdiff/kvdiff.db`. No account, no telemetry.
- Forwards your request bytes unchanged unless you pass a `--heal` flag.
- `--no-store-body` keeps prompt text off disk.

[Safety and privacy in full](https://github.com/flipcyde101/kvdiff/blob/main/docs/guide.md#safety--privacy-guarantees)

## Audit a session offline

From the repository root, try the [three synthetic requests](https://github.com/flipcyde101/kvdiff/blob/main/demo/cache-audit.jsonl) with Node 24 or newer.
The first run of `npx` may download kvdiff. The audit itself runs locally.

```bash
npx @drod915/kvdiff audit-logs --path ./demo/cache-audit.jsonl
```

Turn two reads 20,000 cached tokens. Thirty seconds later the same model reads zero.
Look for one `RAPID_SAME_MODEL_MISS`. Replace the sample path with one local Claude Code
or Codex session file to investigate your own usage. Add `--json` for automation.

These counters flag sessions worth investigating. To see what changed, reproduce the
interaction through the live wrapper. A provider can also lose cache reuse when the
request prefix stays the same. Keep original session logs private.

## Go further

- [Run it as a standing proxy](https://github.com/flipcyde101/kvdiff/blob/main/docs/guide.md#quick-start) for an IDE, or in front of [llama.cpp or vLLM](https://github.com/flipcyde101/kvdiff/blob/main/docs/guide.md#local-llamacpp--vllm)
- [Share a redacted report](https://github.com/flipcyde101/kvdiff/blob/main/docs/guide.md#share-a-report) as Markdown or one HTML page
- [Fail a CI run](https://github.com/flipcyde101/kvdiff/blob/main/docs/guide.md#what-kvdiff-catches) when the cache breaks: `--fail-on-break`, `--min-hit-rate`
- [Roadmap](https://github.com/flipcyde101/kvdiff/blob/main/docs/guide.md#roadmap) and [changelog](https://github.com/flipcyde101/kvdiff/blob/main/CHANGELOG.md)

### Reproduce a CI failure without an API key

With Node 24 or newer, run the examples in a scratch directory. Both ship with the npm package.

```bash
npm install --ignore-scripts --no-save @drod915/kvdiff@0.2.2
node node_modules/@drod915/kvdiff/demo/cache-ci.mjs
node node_modules/@drod915/kvdiff/dist/cli.js audit-logs --path node_modules/@drod915/kvdiff/demo/cache-audit.jsonl
```

For GitHub Actions, add these steps to a job with Node 24. The check verifies that the
detector and repair work on a controlled input. Use your own sanitized agent fixture
to test changes in your application.

```yaml
- run: npm install --prefix .kvdiff-ci --ignore-scripts --no-save @drod915/kvdiff@0.2.2
- run: node .kvdiff-ci/node_modules/@drod915/kvdiff/demo/cache-ci.mjs
```

From a built checkout, run `node demo/cache-ci.mjs`. Each trial sends three requests
through the real CLI to a loopback server. On turn three,
the agent reverses two tools. The server simulates a cache hit when the tool order stays
the same. The example checks the order received, the recorded usage and the CI exit code.

| Run | Turn 3 | `--fail-on-break` |
| --- | --- | --- |
| Original | `TOOL_REORDER` at `$.tools[0].function.name` | 2 |
| With `--heal` from the first turn | Stable order | 0 |

The example exits successfully only when it sees both outcomes. It uses temporary databases
with `--no-store-body` and removes them on exit. The mock tests one OpenAI-compatible request
shape. Real cache reuse depends on the provider.

[Preview a redacted Markdown report](https://flipcyde101.github.io/kvdiff/sample-report.txt)
from a separate simulated MCP session. Review provider and model names, timing, JSON paths,
usage and cost estimates before you share a report. Keep raw excerpts private.

## Development

```bash
git clone https://github.com/flipcyde101/kvdiff.git
cd kvdiff
npm install
npm run build
npm run typecheck
npm test
```

Found a break kvdiff misses or explains badly? [Open an issue](https://github.com/flipcyde101/kvdiff/issues). If it found one for you, a star helps the next person find it.

[MIT license](https://github.com/flipcyde101/kvdiff/blob/main/LICENSE)
