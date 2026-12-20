# Changelog

All notable changes to kvdiff are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `kvdiff report [id] --format md|html [--out <file>] [--force] [--include-excerpts]` writes a one-page share report for a GitHub issue or a post. Markdown goes to stdout unless `--out` is given. HTML is one self-contained file with no scripts, fonts or remote requests (enforced by a Content-Security-Policy meta tag), in the CydeWork Labs look, with a light print stylesheet. It is written to `--out` or `./kvdiff-report-<session>.html`. Reports are redacted by default: no prompt or response text, diff excerpts, request bodies, session label or command, endpoints, hostnames, file paths or keys. JSON paths keep indexes and known schema keys only, and other keys show as `[…]`. Each report carries the pricing date, the kvdiff version and a "Made with kvdiff" backlink. Files are never overwritten without `--force`. `--include-excerpts` adds the before/after excerpts and is refused for privacy-mode turns. Errors exit 1 with a code (`session_not_found`, `output_exists`, `excerpts_unavailable`, `write_failed`), shown as `{"error":{"code":...}}` under `--json`, which otherwise prints a receipt (`schemaVersion: 2`: `redacted`, `excerpts` (`"none"` or `"raw"`), `excerptsIncluded`, `excerptCount`). `--format json` is an alias for `--json`; the text report and `report --json` schema v2 are unchanged.
- Share report redaction and measurement rules: a model id that is not a recognised public model name prints as `local model` (local providers) or `unlisted model`; a diagnosis kind this version has no name for prints a generic sentence, never the stored summary. A report made with `--include-excerpts` holds raw prompt excerpts (clipped to 400 characters, not scrubbed): the report itself, the CLI output (stderr warning, "NOT fully redacted") and the receipt (`redacted: false`, `excerpts: "raw"`) all say so, and every excerpt is listed. Unknown figures are never shown as `$0`: lost dollars and re-read tokens read `price unknown` or `n/a`, approximate figures carry `~` and the reason, incomplete generations (provider error, or "generation unfinished" when no completion evidence arrived) are counted, labelled and left out of the totals, and compactions, unreliable baselines and partial turns have their own chart states. Files are written to a temporary file in the target directory and then published, so a failed write leaves the previous report intact. New report files are created `0600`; `--force` keeps the replaced file's permission bits. On a file system without hard links a report is not published without `--force` (`publish_unsupported`), never copied into place.
- New diagnosis `COMPACTED` ("Context compacted") for agents that compact their context (Claude Code `/compact` and auto-compact, Codex, Gemini CLI): earlier messages replaced by a summary while tools and system prompt stay identical, detected from the request structure for Anthropic messages, OpenAI chat messages and Responses `input`, and Gemini `contents`. Before, such a turn read as `HISTORY_MUTATED`. The diagnosis adds `compaction` (`messagesBefore`, `messagesAfter`, `keptMessages`, `replacedMessages`, `keptPrefixTokens`, `rewrittenTokens`, `recacheUsd` or `null` when unpriced, `expected: true`) and a summary saying one miss per compaction is expected, with advice to keep tools and system prompt cached across it. The UI shows these facts with a neutral tag, the serve-mode line and exit summary list compactions apart from breaks, and the `--demo` Claude session ends with a `/compact` turn.
- Sessions add `compactionCount`; `breakCount` no longer counts `COMPACTED`, so `--fail-on-break` does not fail on a compaction. The new wrap-mode gate `--fail-on-compaction` exits 2 when the agent compacted. Compacted turns still count in the weighted hit rate.
- `docs/faq.md`: whether `--heal` covers MCP servers that rebuild their tool schema (it fixes order only; content changes are `TOOL_MUTATED`), and why the cache misses once after compaction.

### Security

- The session API (`/__kvdiff/api/sessions`, `.../turns`, `/__kvdiff/api/events`) now requires a per-launch access token. `serve`, `ui` and `--demo` print `http://127.0.0.1:<port>/?token=<t>`; opening it sets an `HttpOnly; SameSite=Strict` cookie and redirects to `/`. Scripts send `Authorization: Bearer <t>` using `~/.kvdiff/ui-token-<port>` (`$KVDIFF_HOME/ui-token-<port>`), which is user-only and removed by its own instance on clean shutdown; `ui-token` copies the latest instance's token. The tokenized link is printed only to a terminal: captured output (CI logs, pipes) gets the address and token file instead. Wrap mode writes the token file too. Missing or wrong tokens get HTTP 401 `{"error":{"code":"unauthorized"}}`. Before, any local process could read session metadata and diagnostic excerpts.
- `--no-store-body` no longer keeps prompt excerpts. Diagnosis `prevSnippet`/`currSnippet` are dropped before a turn is saved, so no request text reaches SQLite, the session API, SSE or `report --json`; diagnoses carry `"excerptRedacted":"privacy"` and the UI says "Excerpt hidden (privacy mode)". Byte offset, JSON path, summary, token counts and model remain.
- `kvdiff prune --bodies-only` also clears the excerpts cut from the bodies it clears, including the copy in the next turn that used the body as its baseline, reports `excerptsCleared`, and scrubs excerpts that older versions left in privacy-mode rows.
- Wrap mode labels a session with the executable name and the last four characters of its run id (`claude #3c4d`, so two runs of the same tool are distinguishable), so argument values such as `claude -p "confidential ..."` are no longer stored in `label`/`command`, sent over the session API and SSE, or printed. The self-target upstream error names the provider and the URL origin only, dropping userinfo, path and query-string credentials.
- The Host/Origin check now accepts only the bound address and port (plus `localhost`, `127.0.0.1`, `[::1]` on loopback binds) and also applies to non-loopback binds, which previously allowed every Host.

### Fixed

- `--heal` is now lossless. It reorders tool definitions by moving their original bytes instead of parsing and re-serializing the whole request, so integers beyond 2^53 (for example `{"enum":[9007199254740993]}`), `1.0`, `1e2`, schema key order, string escapes and whitespace reach the provider unchanged. Recursive schema key sorting and JSON whitespace normalization were removed.
- `--heal`, `--heal-cache-key` and `--heal-timestamps` now change only supported generation requests (Anthropic `/v1/messages`, OpenAI chat/completions, responses and completions, Gemini `generateContent`). Embeddings, moderations, files, `count_tokens` and other traffic are forwarded byte-for-byte with their original headers, and `prompt_cache_key` is added only to OpenAI chat/completions and responses requests.
- `--heal-timestamps` no longer reverts intentional edits. It pins only values after a recognized clock label (`Current time:`, `Current UTC:`, `Current date and time:`, `Today's date is`, and similar), and only when every other character of the system text is identical. A changed deadline such as `2026-12-17T10:00:00Z` to `2026-12-18T10:00:00Z` in ordinary prompt text is forwarded as sent, and a literal `<TS>` in the prompt can no longer collide with the old placeholder. A clock field must stand on its own: a `Label: value` field at the start of a line or sentence, or a whole line such as `Today is 2026-12-17`; conditional prose like "process invoices only when the date is 2026-12-31" is never pinned. The value must also end the field: the rest of the line is empty, another `;`- or `|`-separated field, a table cell, or a new sentence; `Current time: 09:00 or later, reject` and `Today's date is 2026-12-17 unless overridden` state a rule and are forwarded as sent.
- `--heal` validates each operation's element shapes before changing anything (chat `messages` must be objects with a string `role`, Responses `input` items need a `role` or `type`, Gemini `contents` must be objects) and forwards anything else byte-for-byte. Tools are reordered only when every tool has a name. Timestamp pinning reads only the fields the operation uses: `instructions` for Responses, leading system and developer messages for chat completions. Only the timestamp bytes are replaced, so the request keeps its own escape spellings, and matching walks the request once (linear in the number of system parts).
- Partial usage is no longer read as a complete measurement. Each turn records which counters the provider reported (`usage.reported`: `prompt`, `cacheRead`, `cacheWrite`, `output`). Output-only usage, an empty Gemini `usageMetadata`, OpenAI-compatible usage without `cached_tokens` (vLLM without `--enable-prompt-tokens-details`), llama.cpp `prompt_n` without `cache_n`, and Anthropic usage without the cache counters are now `USAGE_UNAVAILABLE` with a summary naming the missing counters, `cacheHitRate: null` and `wastedUsd: null`, instead of a measured 0% miss.
- Session hit rates leave out every warm-up, not only session turn 1. A 100k-token cold helper call followed by a 9k/10k hit now reports 90%, not 8.2%. `avgCacheHitRate` and `weightedCacheHitRate` are `null` when no turn after warm-up had measured usage, and `hitRateTurnCount` says how many turns they cover.
- CI gates no longer pass or fail on missing data. With no measured turn after warm-up, `--min-hit-rate` returns `insufficient_data` and wrap mode exits **3** (it used to fail on synthetic zeros from unavailable usage, or silently pass when nothing was recorded). A failed gate still exits **2** and outranks insufficient data. `--fail-on-break` with no recorded turn at all also exits **3** instead of passing, and so does an otherwise passing gate when a turn failed to be stored or a successful response could not be read (the proxy counts both; they are no longer drained as if recorded).
- Unknown costs are no longer shown as authoritative dollars. A turn whose model has no verified rate, or whose usage lacks a billed counter, has `costUsd: null` and a `costStatus` (`priced`, `local`, `unpriced`, `unmeasured`, `legacy`); its dollar loss is `null` while its re-read tokens are still counted. Local inference stays a real `$0` labelled local. Session totals give the known spend, how many turns are unpriced and why, and the price coverage, so a session with $8 of priced usage and unpriced turns reads `$8.0000 known + 3 unpriced turns` instead of `$8`, and an all-unpriced session reads `price unknown` instead of `$0`. This applies to `sessions`, `report`, the serve-mode turn line, the wrap exit summary and the waterfall UI. There, the Session spend tile reads `$X known` with `+ N unpriced turns · P% of turns priced`, the inspector shows `Price unknown` with the reason or `$0 · local`, and the Lost to misses tile counts unpriced misses separately.
- Rows recorded before this version are repriced on open with the current dated rate table, at the time each turn was recorded, instead of keeping the older table's dollars: they become `priced`, `local`, `unpriced` (no verified rate) or `unmeasured` (counters missing) like new turns. A miss's dollar loss is rebuilt from its stored re-read token count; a break saved without one gets a `null` loss. Only rows whose stored usage lacks the counters (or whose model is empty) stay `legacy`, with their dollars reported as unavailable, not as $0. Token counts and diagnoses are otherwise unchanged.
- `kvdiff audit-logs` no longer adds unpriced requests to its dollar estimates as $0. Each source reports `pricedRequests`, `unpricedRequests` and `priceCoverage`; the `estimated*CostUsd` fields are `null` when no request is priced, `estimatedWastedUsd` (and each cause's) is `null` when every loss event is unpriced, with `unpricedLossEvents` / `unpricedEvents` counting them. The text report prints `price unknown` or `$X for N of M requests (P% priced)`.

- Buffered (non-streaming) responses count as complete generations only with the provider's own evidence: a Responses object with status `queued` or `in_progress` (background mode) is `unterminated`, `failed` and `cancelled` are provider errors, an Anthropic message with `stop_reason: null` is unfinished, and an object with no generation field at all is not a finished generation. None of these becomes a cache baseline.
- Request start times keep the real clock. Requests that arrive in the same millisecond get a sub-millisecond arrival fraction for ordering instead of being pushed into later milliseconds, so a burst at the end of a pricing day stays on that day; latency is whole milliseconds.
- The self-target check now covers the connection itself: for an upstream host name on the listener port, kvdiff resolves the name when it connects and refuses (HTTP 508 `kvdiff_self_target`) if any address leads back to this listener, so a DNS answer that changes after startup cannot loop requests. A first-use refusal is kept for 30 seconds, then the name is checked again.
- Wrap mode judges its own session only: it waits for that session's pending recordings and counts only that session's failed recordings and unreadable responses, so another client's error on the same proxy no longer turns a passing run into exit 3. `drainRecordings(timeout, { sessionId })` exposes the same scope. A generation request is counted as pending from the moment it is identified, including while its upstream is being checked.
- A Responses continuation waits only for its own parent: pending parents are matched by session, provider and response id, only requests that arrived earlier are considered, and the wait ends as soon as the parent is stored instead of waiting for unrelated streams. The "recorded without its parent" and "timestamps are not pinned" warnings appear only when that is what happened.
- UI: a turn's loss reads `none` only when a zero was measured, otherwise `unknown`; an unavailable location or unreliable comparison hides stray stored offsets, paths and excerpts in the inspector; healing, generation status and the diagnosis are separate tags (a healed compaction shows both); an unreliable baseline reads "not compared" instead of "warm-up"; the recovery poll no longer cancels its own slow request; and a sessions snapshot that overlapped live updates is followed by one more refresh, so deleted or replaced sessions do not come back.
- The UI token file is named after the listener: `ui-token-<port>` for the default host 127.0.0.1, `ui-token-<host>-<port>` for any other `--host`, so two listeners sharing a port on different addresses no longer overwrite each other's credential.

### Known limitations

- Responses API continuations wait at most 5 seconds for their parent. If kvdiff is still storing the parent (`previous_response_id`) by then, the continuation is compared with the closest earlier turn instead, and kvdiff logs a warning naming the request.
- Rows stored by builds before 0.2.0 kept only the clipped cache-write count, so a contradiction between their counters cannot be found: they are priced from the counts they kept, and only new turns get `usage.conflicts`.
- A diagnosis an older build stored as unreadable JSON is replaced with `UNKNOWN`: no location, an unknown loss and a summary saying it could not be read.
- Choosing a baseline can be slow in a session with very many earlier turns that are rejected as candidates (incomplete generations, other conversations sharing the system prompt), because each one is checked in turn.

### Changed

- `kvdiff sessions --json` and `kvdiff report --json` are now `schemaVersion: 2`. Turns add `costStatus`; `costUsd`, `diagnosis.wastedUsd` and `diagnosis.cacheHitRate` are nullable; `usage.reported` lists the counters the provider sent. Sessions add `knownCostUsd`, `pricedTurnCount`, `localTurnCount`, `unpricedTurnCount`, `unpricedByReason` (`unpriced`, `unmeasured`, `legacy`), `priceCoverage`, `knownWastedUsd`, `unpricedWasteTurnCount` and `hitRateTurnCount`. `totalCostUsd` and `totalWastedUsd` are `null` unless every turn's figure is known; `avgCacheHitRate`, `weightedCacheHitRate` and the cost components are `null` when nothing backs them. `breaksByKind` entries add `unpricedTurns`, and their `wastedUsd` is `null` when no turn of that kind has a known dollar loss. The session API (`/__kvdiff/api/sessions`) and the live event stream carry the same session and turn fields.
- `kvdiff audit-logs --json` is now `schemaVersion: 3` (fields above; error payloads use the same version).

## [0.1.2] - 2026-12-04

Tested live against llama.cpp (Qwen2.5-Coder 1.5B dense and Qwen3.5 9B hybrid attention) and through a mock Anthropic upstream.

### Fixed
- A changed system prompt or reordered tool list is no longer hidden when the request body lists `messages` before `system` or `tools` (the Python SDK key order). kvdiff now compares the cache-relevant sections in each provider's render order (Anthropic: tools, system, messages; OpenAI and llama.cpp chat: system message, tools, conversation; Responses API: instructions, tools, input; Gemini: systemInstruction, tools, contents) and reports the earliest real break with its exact byte offset and JSONPath. Before, these breaks were reported as `UNKNOWN`, or as a healthy hit, at `$.messages[n]`.
- Partial misses are no longer reported as healthy. A turn that re-reads more than a small margin of the previous prompt (5%, with a floor of 64 tokens, 160 for OpenAI's 128-token blocks and 256 for Gemini) is flagged with its cause. Before, a reorder that re-read 382 tokens printed "Cache hit (86%)".
- `TTL_EXPIRED` is provider-specific: 5 minutes for Anthropic (1 hour when `cache_control` sets `ttl: "1h"`), 5 minutes for OpenAI (24 hours with `prompt_cache_retention: "24h"`), and never for local servers, which have no TTL.
- Moving the Anthropic `cache_control` breakpoint to the newest message is not treated as a change.
- Packaging: the `bin` path no longer starts with `./`. npm 11.17 drops such a `bin` entry when publishing, which would have broken `npx @drod915/kvdiff`.

### Added
- Local re-read cost. For llama.cpp and vLLM, where tokens cost $0, each turn records how many previously cached tokens were read again and, when llama.cpp reports `timings.prompt_ms`, how long that took. It shows in the serve-mode turn line (`re-read 1,542 tok (46 s)`), the exit summary, the waterfall waste column, the session KPI and the diff inspector.
- Hybrid-attention note: when a local turn reuses 0 tokens after a change well past the start of the prompt, the diagnosis says this matches hybrid or recurrent-attention models (Qwen 3.5, Qwen 4 and similar) in llama.cpp, which re-read the whole prompt after any change.
- `SLOT_EVICTED`: the prefix bytes matched but a local server reused almost nothing, so another request most likely took the KV slot.
- `LOOKBACK_MISS` is now reported for Anthropic when the prefix matched but less of it was read from cache (breakpoint placement or the 20-block lookback).
- OpenAI misses with an unchanged prefix suggest `prompt_cache_key`.
- Section-aware diffing also covers the Responses API (`previous_response_id` turns are not compared), Gemini `system_instruction`, and llama.cpp `/completion` prompt strings.
- README section "Local llama.cpp / vLLM" with measured dense vs hybrid numbers.

## [0.1.1] - 2026-11-29

### Fixed
- Wrap mode keeps provider destinations inherited from the environment instead of overwriting them (#6, thanks @blucca).
- Wrap mode keeps an inherited Gemini relay (`GOOGLE_GEMINI_BASE_URL`, then `GEMINI_API_BASE_URL`), with `--upstream-gemini` taking priority (#7).

### Changed
- README adds the problem statement, recorded demo output and install options.
- Node typings aligned with Node 24 (#8); dev dependencies and CI actions updated (#1, #2, #3, #4, #10, #11).
- Addressed HOL scanner findings.
- CLI help, diagnosis summaries, the session summary and the UI no longer use em dashes; empty locator values show "n/a".

### Added
- `SECURITY.md`, this changelog and a launch post draft (`docs/launch-draft.md`).

## [0.1.0] - 2026-11-21

First public release.

### Added
- Local proxy for Anthropic, OpenAI, Google Gemini / Antigravity and OpenAI-compatible local servers (`llama.cpp`, vLLM).
- Byte-level longest-common-prefix diff between consecutive requests, mapped to a JSON path.
- Break classification: `TOOL_REORDER`, `TOOL_MUTATED`, `VOLATILE_SYSTEM`, `TTL_EXPIRED`, `MODEL_CHANGED`, `PREFIX_TOO_SHORT`, with an estimate of wasted cost.
- Wrap mode (`kvdiff -- <agent>`), standalone `serve` and `ui` modes, and a localhost waterfall UI.
- Opt-in `--heal`: deterministic tool and schema ordering. Without it, requests are forwarded unmodified.
- Local storage in `node:sqlite` with no native addons.
- `kvdiff --demo`: seeded sessions that need no API keys.

[Unreleased]: https://github.com/flipcyde101/kvdiff/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/flipcyde101/kvdiff/releases/tag/v0.1.2
[0.1.1]: https://github.com/flipcyde101/kvdiff/releases/tag/v0.1.1
[0.1.0]: https://github.com/flipcyde101/kvdiff/releases/tag/v0.1.0
