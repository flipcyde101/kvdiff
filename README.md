<p align="center">
  <a href="https://flipcyde101.github.io/kvdiff/"><img src="./docs/images/banner.webp" width="100%" alt="kvdiff by CydeWork Labs. Find the exact byte that broke your prompt cache. Turn 13 sent mcp_github_get_pr, turn 14 sent mcp_github_list_issues: the first different byte is highlighted."></a>
</p>

<p align="center">
  <b>Catch prompt-cache regressions before you ship an agent change.</b> kvdiff compares requests locally and shows the first differing byte and JSON path alongside reported cache usage and estimated costs when pricing is available.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@drod915/kvdiff"><img src="https://img.shields.io/npm/v/%40drod915%2Fkvdiff?label=npm&color=ff4b30" alt="npm version"></a>
  <a href="https://github.com/flipcyde101/kvdiff/actions/workflows/ci.yml"><img src="https://github.com/flipcyde101/kvdiff/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-e6e6e8" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-24%2B-e6e6e8" alt="Node 24 or newer"></a>
</p>

```bash
npx @drod915/kvdiff --demo       # sample session, no API key
npx @drod915/kvdiff --no-store-body -- claude    # wrap a live agent without saving request bodies
```

[Audit an existing Claude Code or Codex log offline](#audit-a-session-offline) · [Reproduce a CI failure without an API key](#reproduce-a-ci-failure-without-an-api-key)

<p align="center">
  <a href="https://flipcyde101.github.io/kvdiff/"><b>Try it in your browser</b></a> &nbsp;·&nbsp;
  <a href="https://youtu.be/lbXAKDCFzos"><b>Watch the 6-minute explainer</b></a> &nbsp;·&nbsp;
  <a href="./docs/guide.md"><b>Guide</b></a> &nbsp;·&nbsp;
  <a href="./docs/faq.md"><b>FAQ</b></a>
</p>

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

<sub>Measured 2026-12-04 with kvdiff 0.1.2. Hybrid models like this one lose the whole cache on any change; dense models lose only what follows it. <a href="./docs/guide.md#local-llamacpp--vllm">All eight measurements</a>.</sub>

`--heal` sorts tool definitions before the request leaves your machine. It doesn't change Claude Code's requests yet; finding and pricing their breaks works today.

## What it catches

| Break | What happened |
|---|---|
| `TOOL_REORDER` | MCP servers came back in a different order |
| `VOLATILE_SYSTEM` | A timestamp or ID landed in the system prompt |
| `TOOL_MUTATED` | A tool description or schema changed mid-session |
| `HISTORY_MUTATED` | An earlier message was edited or dropped |
| `TTL_EXPIRED` | The bytes matched, but the cache had expired |

[All ten kinds, each with its fix](./docs/guide.md#what-kvdiff-catches)

## Do you need it?

Claude Code `/usage`, VS Code and the Anthropic and OpenAI APIs now explain many cache misses. Check there first. Use kvdiff when you need the exact byte and JSON path, the cost of each miss, or one tool across providers. The [comparison](./docs/guide.md#honest-comparison) also covers other open-source tools and says when they are the better choice.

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
