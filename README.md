<p align="center">
  <a href="https://flipcyde101.github.io/kvdiff/"><img src="./docs/images/banner.webp" width="100%" alt="kvdiff by CydeWork Labs. Find the byte that broke your cache. One orange tool plate lifts from a stack."></a>
</p>

<p align="center">
  <b>Catch prompt-cache regressions before you ship an AI agent.</b><br>
  Compare requests locally. See the first changed byte, its JSON path and the provider’s reported cache usage.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@drod915/kvdiff"><img src="https://img.shields.io/npm/v/%40drod915%2Fkvdiff?label=npm&color=ff4b30" alt="npm version"></a>
  <a href="https://github.com/flipcyde101/kvdiff/actions/workflows/ci.yml"><img src="https://github.com/flipcyde101/kvdiff/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-e6e6e8" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-24%2B-e6e6e8" alt="Node 24 or newer"></a>
</p>

<p align="center">
  <a href="https://flipcyde101.github.io/kvdiff/#lab"><b>Try the interactive demo</b></a> &nbsp;·&nbsp;
  <a href="#audit-a-session-offline">Audit a log</a> &nbsp;·&nbsp;
  <a href="#reproduce-a-ci-failure-without-an-api-key">Test in CI</a> &nbsp;·&nbsp;
  <a href="./docs/guide.md"><b>Guide</b></a> &nbsp;·&nbsp;
  <a href="./docs/faq.md"><b>FAQ</b></a>
</p>

## See it in under a minute

| [![Same tools, new order](./docs/images/reorder.webp)](https://flipcyde101.github.io/kvdiff/#reorder) | [![Where did the hit go?](./docs/images/audit.webp)](https://flipcyde101.github.io/kvdiff/#audit) |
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
    <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/flipcyde101/kvdiff/3ee9b4b2539f79b981a57a40a7acb46c1b7f9b54/docs/images/inspector-phone.png">
    <img src="./docs/images/inspector.png" width="100%" alt="The kvdiff inspector on turn 14: tool order changed at $.tools[9].name, byte 1,670. Cache hit 0%, 109,200 tokens re-read, $0.3767 lost. The text before and after the change is shown.">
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

<sub>Measured December 4, 2026 with kvdiff 0.1.2. This run used one model and one CPU configuration. Reuse depends on the backend and workload. <a href="./docs/guide.md#local-llamacpp--vllm">All eight measurements</a>.</sub>

`--heal` sorts tool definitions before the request leaves your machine. It doesn't change Claude Code's requests yet; finding and pricing their breaks works today.

## What it catches

| Break | What happened |
|---|---|
| `TOOL_REORDER` | MCP servers came back in a different order |
| `VOLATILE_SYSTEM` | A timestamp or ID landed in the system prompt |
| `TOOL_MUTATED` | A tool description or schema changed mid-session |
| `HISTORY_MUTATED` | An earlier message was edited or dropped |
| `TTL_EXPIRED` | The timing and matching prefix suggest that a cache entry expired |

[All ten kinds, each with its fix](./docs/guide.md#what-kvdiff-catches)

## Do you need it?

Claude Code `/usage`, VS Code and the Anthropic and OpenAI APIs explain many cache misses. Use kvdiff when you need the exact byte and JSON path, a cost estimate or a repeatable check across providers. A byte difference alone cannot establish the cause of a provider miss. [Compare the available tools](./docs/guide.md#honest-comparison).

## It stays on your machine

- Listens on `127.0.0.1` and stores sessions in `~/.kvdiff/kvdiff.db`. No account, no telemetry.
- Forwards your request bytes unchanged unless you pass a `--heal` flag.
- `--no-store-body` keeps prompt text off disk.

[Safety and privacy in full](./docs/guide.md#safety--privacy-guarantees)

## Audit a session offline

From the repository root, try the [three synthetic requests](./demo/cache-audit.jsonl) with Node 24 or newer.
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

- [Run it as a standing proxy](./docs/guide.md#quick-start) for an IDE, or in front of [llama.cpp or vLLM](./docs/guide.md#local-llamacpp--vllm)
- [Share a redacted report](./docs/guide.md#share-a-report) as Markdown or one HTML page
- [Fail a CI run](./docs/guide.md#what-kvdiff-catches) when the cache breaks: `--fail-on-break`, `--min-hit-rate`
- [Roadmap](./docs/guide.md#roadmap) and [changelog](./CHANGELOG.md)

### Reproduce a CI failure without an API key

After building this checkout, run `node demo/cache-ci.mjs` with Node 24 or newer.
The example sends three requests through the real CLI to a loopback server. On turn three,
the agent reverses two tools. The server simulates a cache hit when the tool order stays
the same. The example checks the order received, the recorded usage and the CI exit code.

| Run | Turn 3 | `--fail-on-break` |
| --- | --- | --- |
| Original | `TOOL_REORDER` at `$.tools[0].function.name` | 2 |
| With `--heal` from the first turn | Stable order | 0 |

The example exits successfully only when it sees both outcomes. It uses temporary databases
with `--no-store-body` and removes them on exit. The mock tests one OpenAI-compatible request
shape. Real cache reuse depends on the provider.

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

[MIT license](./LICENSE)
