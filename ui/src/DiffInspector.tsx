import { useState } from "preact/hooks";
import type { TurnSummary } from "./api.js";
import { highlightSnippetAt } from "../../src/diff/highlight.js";
import {
  compactionFigures,
  diagnosisLabel,
  generationLabel,
  hitLabel,
  inspectorHitText,
  inspectorLocation,
  compactionRejectedNote,
  isBreakTurn,
  lossIsHot,
  possibleCompactionFacts,
  possibleCompactionNote,
  promptCountersLabel,
  snippetDiffs,
  snippetSourceLabel,
  turnCostLabel,
  turnLossLabel,
  splitHealNotes,
  usageConflictNote,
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
  const healNotes = splitHealNotes(turn.healChanges);
  const isBreak = isBreakTurn(turn);
  const { prev: prevDiff, curr: currDiff } = snippetDiffs(d);
  const prevTurnLabel = snippetSourceLabel(turn);
  const gen = generationLabel(turn);
  const hitCell = hitLabel(turn);
  const hit = inspectorHitText(turn);
  const cost = turnCostLabel(turn);
  const compaction = d.kind === "COMPACTED" ? d.compaction : undefined;
  // A turn shaped like a compaction, with partial evidence: a note, not an expected re-cache.
  const possible = possibleCompactionNote(turn);
  const possibleFacts = possibleCompactionFacts(d);
  // A compaction candidate the store did not use, and why.
  const rejected = compactionRejectedNote(d);
  const conflict = usageConflictNote(turn.usage);
  const loss = turnLossLabel(turn);
  // A11: an unavailable location (or unreliable baseline) hides stray stored coordinates too.
  const where = inspectorLocation(d);
  const location = where.note;
  const knownLoss = d.wastedUsd !== null && d.wastedUsd > 0;
  const lossLabel = compaction ? "One-time re-cache" : knownLoss ? "Lost to this miss" : "Re-read";
  const lossHot = lossIsHot(turn);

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
          Turn {turn.turnIndex} · {diagnosisLabel(turn)}
          {turn.healed && <span class="tag healed insp-tag">Healed</span>}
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
          <dd class={where.showCoordinates && d.jsonPath !== null ? "" : "muted"}>
            {where.jsonPath}
            {where.inferred && <span class="figure-note figure-flag">{where.inferred}</span>}
          </dd>
        </div>
        <div class="figure">
          <dt>Byte offset</dt>
          <dd class={where.showCoordinates ? "" : "muted"}>{where.byteOffset}</dd>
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
            {compactionFigures(compaction).map((f) => (
              <div class="figure" key={f.label}>
                <dt>{f.label}</dt>
                <dd>{f.value}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      {possible && possibleFacts && (
        <section class="compaction possible" aria-label="Possible context compaction">
          <p class="compaction-note" role="note">
            <strong>{possible.title}:</strong> {possible.detail}
          </p>
          <dl class="figures compaction-figures">
            {compactionFigures(possibleFacts).map((f) => (
              <div class="figure" key={f.label}>
                <dt>{f.label}</dt>
                <dd>{f.value}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      {rejected && (
        <p class="gen-note" role="note">
          <strong>{rejected.title}:</strong> {rejected.detail}
        </p>
      )}

      {conflict && (
        <div class="gen-note conflict-note" role="note">
          <p>
            <strong>{conflict.title}:</strong> {conflict.detail}
          </p>
          <ul>
            {conflict.rows.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </div>
      )}

      {healNotes.applied.length > 0 && (
        <p class="heal">
          <strong>--heal applied:</strong> {healNotes.applied.join(" · ")}
        </p>
      )}

      {healNotes.skipped.length > 0 && (
        <p class="heal">
          <strong>--heal skipped, request forwarded unchanged:</strong> {healNotes.skipped.join(" · ")}
        </p>
      )}

      {location && (
        <p class="snip-hidden" role="note">
          <strong>{location.title}.</strong> {location.detail}
        </p>
      )}

      {!location && d.excerptRedacted && !d.prevSnippet && !d.currSnippet && d.byteOffset !== null && (
        <p class="snip-hidden">
          {d.excerptRedacted === "privacy"
            ? "Excerpt hidden (privacy mode). kvdiff ran with --no-store-body, so no request text is stored or sent; the byte offset and JSON path above still show where the prompt changed."
            : "Excerpt removed by prune: the request body it came from was cleared. The byte offset and JSON path above still show where the prompt changed."}
        </p>
      )}

      {where.showSnippets && (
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
