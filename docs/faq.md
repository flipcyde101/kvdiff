# kvdiff FAQ

## Does `--heal` catch MCP servers that rebuild their tool schema on every connect?

It depends on what the server changes.

- **Order only.** If the server registers the same tools in a different order after a reconnect, kvdiff reports `TOOL_REORDER` and `--heal` fixes it: before the request leaves your machine it sorts the whole tool definitions in `tools[]` (and Gemini `functionDeclarations[]`) by name, so the cached prefix stays byte-identical across reconnects.
- **Content.** If the server rewrites a tool's content (its description, its input schema, or even the key order inside the schema), `--heal` does not touch it. `--heal` is lossless on purpose: it only moves whole tool definitions and never re-serializes or edits them. kvdiff then reports `TOOL_MUTATED` with the exact byte offset and JSON path (for example `$.tools[3].description`), and shows the bytes before and after.

The fix for a content change is on the server side: make the MCP server emit a stable description and schema (no counters, timestamps, connection IDs or nondeterministic key order), or pin the tool definitions in your client config. `--heal-timestamps` only covers whole labelled clock lines in the system prompt (a line that is just `Current time: ...`), not tool definitions.

Two limits. `--heal` changes a request only when it can read every part of it; a request it cannot read is forwarded as sent, and the exit summary counts those (`Heal: ...`). Claude Code 2.1.332 sends a system message inside `messages` on every request, which kvdiff does not heal, so `--heal` currently changes none of its requests. And on Claude models that check thinking blocks against the prompt they came from (Fable 5.2 and Mythos, possibly the 5.5 models), use `--heal` for a whole conversation or not at all: a conversation whose tool list is sorted in some requests and not in others is refused by the provider with HTTP 400.

## Why does my cache miss after compaction?

Coding agents compact long conversations: Claude Code `/compact` and auto-compact, Codex compaction and Gemini CLI compression replace the earlier messages with a summary and continue. The tools and system prompt usually stay identical, so that part of the cache still hits, but the rewritten history has never been cached and must be written once.

kvdiff recognises the compacted request from its structure: the history got shorter, most of the earlier turn's messages are gone, the tools and system prompt are byte-identical, and the first message is the agent's own summary. It then reports one of two things.

**`COMPACTED`** (shown as "Context compacted") is a confirmed compaction: not a break and not a loss. Confirming needs proof that the unchanged part (tools, system prompt and any kept messages) was read from cache in full, and a provider only reports how many prompt tokens were read from cache, not where the read ended. So kvdiff confirms only when the cache reads reach an upper bound of that part's size (the smaller of the earlier prompt's token count and the part's size in bytes), when that bound and the new messages' size in bytes together can hold the whole measured prompt, and only for a request that carries a Claude Code session identity (`metadata.user_id`), which links it to the turn it compacted. The diagnosis says how many messages were replaced (messages before → after), how many prompt tokens were still read from cache, how many were not, and what processing those cost once over reading them from cache (`Price unknown` when the model has no verified rate). When more messages follow the summary, that figure also holds them and reads "at most", rounded up so the figure shown is never below the bound (`"recacheUsd": 0.01644` below reads "at most $0.0165"). The same facts are in the turn's JSON as `diagnosis.compaction`:

```json
{
  "messagesBefore": 16,
  "messagesAfter": 2,
  "keptMessages": 0,
  "replacedMessages": 16,
  "keptPrefixTokens": 78000,
  "uncachedTokens": 4800,
  "cacheWriteTokens": 4640,
  "prefixService": "served",
  "rewrittenTokens": 4800,
  "attribution": "upper_bound",
  "recacheUsd": 0.01644,
  "confidence": "confirmed",
  "expected": true
}
```

**A possible compaction** is a turn that keeps the compaction facts (`"confidence": "possible"`, `"expected": false`, `"recacheUsd": null`) without the proof above. Real prompts run about four bytes per token, so the proof is rarely possible, and this is how a real compaction normally appears. kvdiff counts no loss on a compaction, so a possible compaction's loss is not measured: it is shown as unknown, never as $0.

- The counts cannot tell (`"prefixService": "unknown"`, `"evidenceGaps": []`), the usual outcome for a recognised compaction with a Claude Code session identity. The turn is kind `NONE` with `wastedUsd: null` and counts in the session's `wasteUnknownTurnCount`, even when its cache reads are within the ordinary hit margin. Only a turn that is no possible compaction (an ordinary hit, or a history only shaped like one, with a structural gap) records a measured $0.
- The bound is unknown: the request carries context kvdiff cannot size (server tools, MCP servers, stored prompts, a Responses `conversation`, context caches, output schemas, OpenAI Chat `functions` or `web_search_options`), the kept part itself (tools, system prompt, kept messages) holds inline media, documents or other opaque content, or nothing was kept in front of the summary. The reads cannot confirm anything, so the turn is a possible compaction as above. Opaque content among the new items after the summary leaves the bound known: it only exempts the request from the check that the two sizes can hold the measured prompt.
- There is no conversation identity (`"evidenceGaps": ["baseline_not_proven"]`, `predecessorTurnIndex`): OpenAI/Codex, Gemini and local requests carry none, and a `prompt_cache_key` routes a cache without naming a conversation. The note names the turn the request may have compacted, it is not compared with that turn, and its loss is unknown too. These compactions are never confirmed.

The UI tags such a turn "Possible compaction"; the terminal summary, `kvdiff report` and the share report list the turns.

One miss per compaction is expected. Only repeated misses on the turns after it are a problem; those show up as their own break kinds. To keep the miss small:

- Keep the system prompt and tools byte-stable, so they stay cached across the compaction.
- On Anthropic, put a `cache_control` breakpoint at the end of the system prompt. Tools render before the system prompt, so that one breakpoint keeps both cached when the history changes.
- On OpenAI, set `prompt_cache_key` so the compacted conversation is routed to the same cache. (The key helps the provider's cache; kvdiff does not use it to link a compaction to its conversation.)

In CI, `--fail-on-break` does not fail on a compaction. Use `--fail-on-compaction` if you want a run that compacts to fail: it exits 2 whether kvdiff confirmed the compaction or reports it as a possible one (the request is the agent's own compaction, and only the link to the earlier turn or the cache accounting is unproven), and it exits 3 (insufficient data), never 0, when a turn is only shaped like a compaction or is a compaction candidate kvdiff could not judge. It can only fail on a compaction kvdiff recognises (see Limits). Use `--min-hit-rate` to catch a session whose cache keeps missing. A compacted turn still counts in the weighted hit rate with its real cache reads.

Limits:

- kvdiff reads the compaction from the request structure, so it needs the earlier turn's request body. When that body was pruned, or under `--no-store-body` once it has left kvdiff's memory (a restart, or many turns later), the turn is diagnosed from token counts only.
- The summary must be the first message and alone in it: one text part that opens with the agent's own continuation wording, or a Responses `compaction` item. A summary with other wording, behind kept messages, or sharing its message with another part (a context reminder in front of it, for example) is not recognised. Neither is a compaction whose request also changes the tools or the system prompt (Claude Code's billing line aside, see below).
- A compaction kvdiff does not recognise is read like any other request: usually as a first turn with no reliable comparison turn, or as the continuation of an earlier, shorter turn. It gets no note, no loss is counted for the rewritten history, and `--fail-on-compaction` does not fail on it.
- Claude Code starts its system prompt with a billing line (`x-anthropic-billing-header: cc_version=...; cc_entrypoint=...;`) whose value follows the first message, so it changes when a compaction rewrites that message. That line alone, in that exact shape and in front, is not counted as a system prompt change when the first message changed too; any other change is. The Agent SDK build of Claude Code (2.1.353, checked on 2026-12-20) sends its summary last in a first message of several parts, behind about 60 kept messages, a form kvdiff does not recognise.
- A session's compaction count and re-cache figure cover confirmed compactions only.
