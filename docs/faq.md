# kvdiff FAQ

## Does `--heal` catch MCP servers that rebuild their tool schema on every connect?

It depends on what the server changes.

- **Order only.** If the server registers the same tools in a different order after a reconnect, kvdiff reports `TOOL_REORDER` and `--heal` fixes it: before the request leaves your machine it sorts the whole tool definitions in `tools[]` (and Gemini `functionDeclarations[]`) by name, so the cached prefix stays byte-identical across reconnects.
- **Content.** If the server rewrites a tool's content (its description, its input schema, or even the key order inside the schema), `--heal` does not touch it. `--heal` is lossless on purpose: it only moves whole tool definitions and never re-serializes or edits them. kvdiff then reports `TOOL_MUTATED` with the exact byte offset and JSON path (for example `$.tools[3].description`), and shows the bytes before and after.

The fix for a content change is on the server side: make the MCP server emit a stable description and schema (no counters, timestamps, connection IDs or nondeterministic key order), or pin the tool definitions in your client config. `--heal-timestamps` only covers whole labelled clock lines in the system prompt (a line that is just `Current time: ...`), not tool definitions.

## Why does my cache miss after compaction?

Coding agents compact long conversations: Claude Code `/compact` and auto-compact, Codex compaction and Gemini CLI compression replace the earlier messages with a summary and continue. The tools and system prompt usually stay identical, so that part of the cache still hits, but the rewritten history has never been cached and must be written once.

kvdiff reports such a turn as `COMPACTED` (shown as "Context compacted"), not as a break. The diagnosis says how many messages were replaced (messages before → after), how many prompt tokens were still read from cache (tools, system prompt and any kept messages), how many tokens were cached again, and what that one-time re-cache cost (`Price unknown` when the model has no verified rate). The same facts are in the turn's JSON as `diagnosis.compaction`:

```json
{
  "messagesBefore": 16,
  "messagesAfter": 2,
  "keptMessages": 0,
  "replacedMessages": 16,
  "keptPrefixTokens": 78000,
  "rewrittenTokens": 4800,
  "recacheUsd": 0.01644,
  "expected": true
}
```

One miss per compaction is expected. Only repeated misses on the turns after it are a problem; those show up as their own break kinds. To keep the miss small:

- Keep the system prompt and tools byte-stable, so they stay cached across the compaction.
- On Anthropic, put a `cache_control` breakpoint at the end of the system prompt. Tools render before the system prompt, so that one breakpoint keeps both cached when the history changes.
- On OpenAI, set `prompt_cache_key` so the compacted conversation is routed to the same cache.

In CI, `--fail-on-break` does not fail on a compaction. Use `--fail-on-compaction` if you want a run that compacts to fail: it exits 2 whether kvdiff confirmed the compaction or reports it as a possible one (the request is the agent's own compaction, and only the link to the earlier turn or the cache accounting is unproven), and it exits 3 (insufficient data), never 0, when a turn is only shaped like a compaction. Use `--min-hit-rate` to catch a session whose cache keeps missing. A compacted turn still counts in the weighted hit rate with its real cache reads.

Limits: kvdiff recognizes a compaction from the request structure, so it needs the previous turn's request body; when that body was pruned, or under `--no-store-body` once it has left kvdiff's memory, the turn is diagnosed from token counts only. A compacted request that carries only one message with a new first message cannot be told apart from a new conversation, so it is shown as a warm-up (`FIRST_TURN`) instead.
