import { useState } from "preact/hooks";
import type { TurnSummary } from "./api.js";
import { highlightSnippetAt } from "../../src/diff/highlight.js";
import { KIND_LABEL, formatSeconds, formatTokens, isBreakTurn, turnCostLabel } from "./labels.js";

export { highlightSnippetAt };

interface Props {
  turn: TurnSummary | null;
}

export function DiffInspector({ turn }: Props) {
  const [copied, setCopied] = useState<"idle" | "ok" | "failed">("idle");

  if (!turn) {
    return (
      <div class="insp-empty">
        Select a turn to see the exact byte where its prompt stopped matching the cache.
      </div>
    );
  }

  const d = turn.diagnosis;
  const isBreak = isBreakTurn(turn);
  const prevDiff = highlightSnippetAt(d.prevSnippet, d.currSnippet, d.prevHighlightOffset);
  const currDiff = highlightSnippetAt(d.currSnippet, d.prevSnippet, d.currHighlightOffset);
  const prevTurnLabel = typeof d.prevTurnIndex === "number" ? `Turn ${d.prevTurnIndex}` : `Turn ${turn.turnIndex - 1}`;
  const hit =
    d.kind === "USAGE_UNAVAILABLE" || d.cacheHitRate === null
      ? "n/a"
      : d.kind === "FIRST_TURN"
        ? "warm-up"
        : `${Math.round(d.cacheHitRate * 100)}%`;
  const wastedUsd = d.wastedUsd ?? 0;
  const cost = turnCostLabel(turn);

  const copyJsonReport = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(turn, null, 2));
      setCopied("ok");
    } catch {
      setCopied("failed");
    }
    setTimeout(() => setCopied("idle"), 2000);
  };

  return (
    <div class="inspector-card">
      <div class="insp-top">
        <h2 class="insp-title">
          Turn {turn.turnIndex} · {turn.healed ? "Healed" : KIND_LABEL[d.kind]}
          <small>
            {turn.provider} · {turn.model}
            {d.kind !== "NONE" && d.kind !== "FIRST_TURN" ? ` · ${d.kind}` : ""}
          </small>
        </h2>
        <div class="insp-actions">
          <button type="button" class="ghost-btn" onClick={() => void copyJsonReport()}>
            {copied === "ok" ? "Copied" : copied === "failed" ? "Copy unavailable" : "Copy JSON"}
          </button>
        </div>
      </div>

      <p class="summary">{d.summary}</p>

      <dl class="figures">
        <div class="figure">
          <dt>Cache hit</dt>
          <dd class={isBreak ? "hot" : ""}>{hit}</dd>
        </div>
        <div class="figure">
          <dt>Turn cost</dt>
          <dd>
            {cost.text}
            {cost.note ? ` (${cost.note})` : ""}
          </dd>
        </div>
        <div class="figure">
          <dt>{wastedUsd > 0 ? "Lost to this miss" : "Re-read"}</dt>
          <dd class={wastedUsd > 0 || (d.wastedTokens ?? 0) > 0 ? "hot" : ""}>
            {wastedUsd > 0
              ? `$${wastedUsd.toFixed(4)}`
              : (d.wastedTokens ?? 0) > 0
                ? `${formatTokens(d.wastedTokens ?? 0)} tok${typeof d.wastedMs === "number" && d.wastedMs > 0 ? ` · ${formatSeconds(d.wastedMs)}` : ""}`
                : "none"}
          </dd>
        </div>
        <div class="figure">
          <dt>JSONPath</dt>
          <dd>{d.jsonPath ?? "n/a"}</dd>
        </div>
        <div class="figure">
          <dt>Byte offset</dt>
          <dd>{d.byteOffset !== null ? d.byteOffset.toLocaleString("en-US") : "n/a"}</dd>
        </div>
        <div class="figure">
          <dt>Prompt tokens</dt>
          <dd>
            {formatTokens(turn.usage.cacheReadTokens)} read · {formatTokens(turn.usage.cacheWriteTokens)} write ·{" "}
            {formatTokens(turn.usage.inputTokens)} uncached
            {typeof turn.usage.promptMs === "number" && turn.usage.promptMs > 0
              ? ` · ${(turn.usage.promptMs / 1000).toFixed(1)} s eval`
              : ""}
          </dd>
        </div>
      </dl>

      {turn.healChanges.length > 0 && (
        <p class="heal">
          <strong>--heal applied:</strong> {turn.healChanges.join(" · ")}
        </p>
      )}

      {d.locationUnavailable && (
        <p class="snip-hidden">
          Break location unavailable ({d.locationUnavailable}): the baseline turn's request body was not available, so
          kvdiff did not compare bytes. The kind and token counts above come from usage and timing only.
        </p>
      )}

      {d.excerptRedacted && !d.prevSnippet && !d.currSnippet && d.byteOffset !== null && (
        <p class="snip-hidden">
          {d.excerptRedacted === "privacy"
            ? "Excerpt hidden (privacy mode). kvdiff ran with --no-store-body, so no request text is stored or sent; the byte offset and JSON path above still show where the prompt changed."
            : "Excerpt removed by prune: the request body it came from was cleared. The byte offset and JSON path above still show where the prompt changed."}
        </p>
      )}

      {d.byteOffset !== null && (d.prevSnippet || d.currSnippet) && (
        <div class="snips">
          <div>
            <div class="snip-label">
              <span>{prevTurnLabel} · before</span>
              <span>removed</span>
            </div>
            <pre class="snip">
              <span class="same">{prevDiff.prefix}</span>
              <span class="del">{prevDiff.changed}</span>
              <span>{prevDiff.rest}</span>
            </pre>
          </div>
          <div>
            <div class="snip-label">
              <span>Turn {turn.turnIndex} · first different byte</span>
              <span>added</span>
            </div>
            <pre class="snip">
              <span class="same">{currDiff.prefix}</span>
              <span class="ins">{currDiff.changed}</span>
              <span>{currDiff.rest}</span>
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
