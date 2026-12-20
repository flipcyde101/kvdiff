import { useState } from "preact/hooks";
import type { TurnSummary } from "./api.js";
import { highlightSnippetAt } from "../../src/diff/highlight.js";
import {
  formatTokens,
  generationLabel,
  hitLabel,
  isBreakTurn,
  locationUnavailableNote,
  promptCountersLabel,
  snippetDiffs,
  turnCostLabel,
  turnKindLabel,
  turnLossLabel,
} from "./labels.js";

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
  const { prev: prevDiff, curr: currDiff } = snippetDiffs(d);
  const prevTurnLabel = typeof d.prevTurnIndex === "number" ? `Turn ${d.prevTurnIndex}` : `Turn ${turn.turnIndex - 1}`;
  const gen = generationLabel(turn);
  const hitCell = hitLabel(turn);
  const hit =
    d.kind === "FIRST_TURN"
      ? d.cacheHitRate === null
        ? "n/a"
        : "warm-up"
      : gen && hitCell.text !== "n/a"
        ? `${hitCell.text} · partial`
        : hitCell.text;
  const cost = turnCostLabel(turn);
  const compaction = d.kind === "COMPACTED" ? d.compaction : undefined;
  const loss = turnLossLabel(turn);
  const location = d.locationUnavailable ? locationUnavailableNote(d.locationUnavailable) : null;
  const knownLoss = d.wastedUsd !== null && d.wastedUsd > 0;
  const lossLabel = compaction ? "One-time re-cache" : knownLoss ? "Lost to this miss" : "Re-read";
  const lossHot = !compaction && (knownLoss || (d.wastedTokens ?? 0) > 0);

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
          Turn {turn.turnIndex} · {turnKindLabel(turn)}
          {gen && <span class="tag incomplete insp-tag">{gen.text}</span>}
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

      {gen && (
        <p class="gen-note" role="note">
          <strong>{gen.text}:</strong> {gen.detail}
        </p>
      )}

      <p class="summary">{d.summary}</p>

      <dl class="figures">
        <div class="figure">
          <dt>Cache hit</dt>
          <dd class={hitCell.tone === "muted" ? "muted" : isBreak ? "hot" : ""}>{hit}</dd>
        </div>
        <div class="figure">
          <dt>Turn cost</dt>
          <dd class={turn.costUsd === null ? "muted" : ""}>
            {cost.text}
            {cost.note && <span class="figure-note">{cost.note}</span>}
          </dd>
        </div>
        <div class="figure">
          <dt>{lossLabel}</dt>
          <dd class={lossHot ? "hot" : loss === "unknown" ? "muted" : ""}>{loss}</dd>
        </div>
        <div class="figure">
          <dt>JSONPath</dt>
          <dd class={d.jsonPath === null ? "muted" : ""}>{d.jsonPath ?? (location ? "not comparable" : "n/a")}</dd>
        </div>
        <div class="figure">
          <dt>Byte offset</dt>
          <dd class={d.byteOffset === null ? "muted" : ""}>
            {d.byteOffset !== null ? d.byteOffset.toLocaleString("en-US") : location ? "not comparable" : "n/a"}
          </dd>
        </div>
        <div class="figure">
          <dt>Prompt tokens</dt>
          <dd>
            {promptCountersLabel(turn.usage)}
            {typeof turn.usage.promptMs === "number" && turn.usage.promptMs > 0
              ? ` · ${(turn.usage.promptMs / 1000).toFixed(1)} s eval`
              : ""}
          </dd>
        </div>
      </dl>

      {compaction && (
        <section class="compaction" aria-label="Context compaction">
          <p class="compaction-note">
            <strong>Expected:</strong> the agent compacted its context, so the rewritten history is cached once more.
            One miss per compaction is normal; only repeated misses on the turns after it are a problem.
          </p>
          <dl class="figures compaction-figures">
            <div class="figure">
              <dt>Messages</dt>
              <dd>
                {formatTokens(compaction.messagesBefore)} → {formatTokens(compaction.messagesAfter)}
              </dd>
            </div>
            <div class="figure">
              <dt>Replaced</dt>
              <dd>
                {formatTokens(compaction.replacedMessages)}
                {compaction.keptMessages > 0 ? ` · ${formatTokens(compaction.keptMessages)} kept` : ""}
              </dd>
            </div>
            <div class="figure">
              <dt>Still cached</dt>
              <dd>{formatTokens(compaction.keptPrefixTokens)} tok</dd>
            </div>
            <div class="figure">
              <dt>Rewritten</dt>
              <dd>{formatTokens(compaction.rewrittenTokens)} tok</dd>
            </div>
            <div class="figure">
              <dt>One-time cost</dt>
              <dd>{compaction.recacheUsd === null ? "Price unknown" : `$${compaction.recacheUsd.toFixed(4)}`}</dd>
            </div>
          </dl>
        </section>
      )}

      {turn.healChanges.length > 0 && (
        <p class="heal">
          <strong>--heal applied:</strong> {turn.healChanges.join(" · ")}
        </p>
      )}

      {location && (
        <p class="snip-hidden" role="note">
          <strong>{location.title}.</strong> {location.detail}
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
              {prevDiff.changed ? (
                <span class="del">{prevDiff.changed}</span>
              ) : (
                <span class="gap" role="img" aria-label="nothing removed here: text was added after this point" title="Nothing removed here: text was added after this point" />
              )}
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
              {currDiff.changed ? (
                <span class="ins">{currDiff.changed}</span>
              ) : (
                <span class="gap" role="img" aria-label="nothing added here: text was removed after this point" title="Nothing added here: text was removed after this point" />
              )}
              <span>{currDiff.rest}</span>
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
