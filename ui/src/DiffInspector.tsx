import { useState } from "preact/hooks";
import type { TurnSummary } from "./api.js";
import { highlightSnippetAt } from "../../src/diff/highlight.js";

export { highlightSnippetAt };

interface Props {
  turn: TurnSummary | null;
}

export function DiffInspector({ turn }: Props) {
  const [copied, setCopied] = useState(false);

  if (!turn) {
    return (
      <div class="inspector empty">
        <p>Select a turn from the waterfall to inspect byte-level prefix divergence.</p>
      </div>
    );
  }

  const d = turn.diagnosis;
  const isBreak = d.kind !== "NONE" && d.kind !== "FIRST_TURN" && d.kind !== "USAGE_UNAVAILABLE";
  const prevDiff = highlightSnippetAt(d.prevSnippet, d.currSnippet, d.prevHighlightOffset);
  const currDiff = highlightSnippetAt(d.currSnippet, d.prevSnippet, d.currHighlightOffset);
  const prevTurnLabel =
    typeof d.prevTurnIndex === "number" ? `Turn #${d.prevTurnIndex}` : `Turn #${turn.turnIndex - 1}`;

  const copyJsonReport = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(turn, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // clipboard API unavailable in non-secure context
    }
  };

  return (
    <div class="inspector">
      <div class="inspector-header">
        <div>
          <span class="turn-badge">Turn #{turn.turnIndex}</span>
          <span class={`pill ${isBreak ? "pill-red" : turn.healed ? "pill-cyan" : "pill-green"}`}>
            {turn.healed ? "HEALED" : d.kind}
          </span>
          <span class="meta-chip">{turn.provider}</span>
          <span class="meta-chip">{turn.model}</span>
        </div>
        <div class="inspector-cost">
          <span>Hit: <strong>{d.kind === "USAGE_UNAVAILABLE" ? "n/a" : `${Math.round(d.cacheHitRate * 100)}%`}</strong></span>
          <span>
            Cost: <strong>${turn.costUsd.toFixed(4)}</strong>
            {d.pricingKnown === false && <span class="meta-chip">unknown rate</span>}
          </span>
          {d.wastedUsd > 0 && (
            <span class="waste-text">Wasted: <strong>-${d.wastedUsd.toFixed(4)}</strong></span>
          )}
          {(d.wastedTokens ?? 0) > 0 && (
            <span class="waste-text">
              Re-read: <strong>{Math.round(d.wastedTokens ?? 0).toLocaleString("en-US")} tok</strong>
              {typeof d.wastedMs === "number" && d.wastedMs > 0 && (
                <strong> ({d.wastedMs >= 10_000 ? (d.wastedMs / 1000).toFixed(0) : (d.wastedMs / 1000).toFixed(1)} s)</strong>
              )}
            </span>
          )}
          <button type="button" class="copy-btn" onClick={() => void copyJsonReport()}>
            {copied ? "Copied!" : "Copy JSON"}
          </button>
        </div>
      </div>

      <p class="diag-summary">{d.summary}</p>

      <div class="locator-bar">
        <div>
          <span class="locator-label">JSONPath</span>
          <code class="locator-value">{d.jsonPath ?? "n/a"}</code>
        </div>
        <div>
          <span class="locator-label">UTF-8 Byte Offset</span>
          <code class="locator-value">{d.byteOffset !== null ? d.byteOffset.toLocaleString() : "n/a"}</code>
        </div>
        <div>
          <span class="locator-label">Prompt Tokens</span>
          <code class="locator-value">
            {turn.usage.cacheReadTokens.toLocaleString()} read · {turn.usage.cacheWriteTokens.toLocaleString()} write · {turn.usage.inputTokens.toLocaleString()} uncached
            {typeof turn.usage.promptMs === "number" && turn.usage.promptMs > 0
              ? ` · ${(turn.usage.promptMs / 1000).toFixed(1)} s prompt eval`
              : ""}
          </code>
        </div>
      </div>

      {turn.healChanges.length > 0 && (
        <div class="heal-banner">
          <strong>--heal applied:</strong> {turn.healChanges.join(" · ")}
        </div>
      )}

      {d.byteOffset !== null && (d.prevSnippet || d.currSnippet) && (
        <div class="snippet-grid">
          <div class="snippet-box">
            <div class="snippet-title">Previous Turn ({prevTurnLabel})</div>
            <pre class="snippet-code">
              <span class="tok-same">{prevDiff.prefix}</span>
              <span class="tok-del">{prevDiff.changed}</span>
              <span class="tok-rest">{prevDiff.rest}</span>
            </pre>
          </div>
          <div class="snippet-box">
            <div class="snippet-title">Current Turn (Turn #{turn.turnIndex}): First Divergent Byte</div>
            <pre class="snippet-code">
              <span class="tok-same">{currDiff.prefix}</span>
              <span class="tok-ins">{currDiff.changed}</span>
              <span class="tok-rest">{currDiff.rest}</span>
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
