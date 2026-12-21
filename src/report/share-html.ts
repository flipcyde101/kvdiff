/**
 * Self-contained HTML share report: one file, inline CSS and SVG, no scripts, fonts or remote
 * resources (a Content-Security-Policy meta tag enforces it). CydeWork Labs product look, with a
 * light print stylesheet. Every string from the model is escaped.
 */
import { possibleCompactionsText } from "./measure-labels.js";
import { BACKLINK_TEXT, BACKLINK_URL, INFERRED_SHORT, unreliableBaselineText, usageConflictsText, type ShareModel, type ShareTurnBar } from "./share.js";

/** CydeWork Labs CW mark (ui/public/assets/brand/mark.svg), inlined. */
const CW_MARK = `<svg class="mark" viewBox="-2.1 -2.18 4.2 4.36" role="img" aria-label="CydeWork Labs"><g transform="scale(1,-1)"><path class="mark-hex" fill="#fff9f6" d="M1.794,0.9649999999999999Q1.794,1.015 1.750711624881313,1.0400223216265765L0.04328837511868698,2.0269776783734232Q0,2.052 -0.04332506516755829,2.027041259482361L-1.7376749348324416,1.0509587405176388Q-1.781,1.026 -1.781,0.976L-1.781,-0.976Q-1.781,-1.026 -1.7376749348324416,-1.0509587405176388L-0.04332506516755829,-2.027041259482361Q0,-2.052 0.04328837511868698,-2.0269776783734232L1.750711624881313,-1.0400223216265765Q1.794,-1.015 1.794,-0.9649999999999999L1.794,-0.409Q1.794,-0.359 1.75069072069757,-0.38398612267447885L0.043309279302430025,-1.369013877325521Q0,-1.394 -0.04335034167647156,-1.3690851876079073L-1.1676496583235285,-0.7229148123920927Q-1.211,-0.698 -1.211,-0.6479999999999999L-1.211,0.6479999999999999Q-1.211,0.698 -1.1676496583235285,0.7229148123920927L-0.04335034167647156,1.3690851876079073Q0,1.394 0.043309279302430025,1.369013877325521L1.75069072069757,0.38398612267447885Q1.794,0.359 1.794,0.409Z"/><path fill="#ff3922" d="M-0.9814059211617105,0.5278339470857627Q-0.998,0.575 -0.9543620926438434,0.5994076430975113L-0.6286379073561565,0.7815923569024887Q-0.585,0.806 -0.5729341515567126,0.7574776824405138L-0.3640658484432874,-0.08247768244051384Q-0.352,-0.131 -0.33624358654708403,-0.08354754553133453L-0.10975641345291595,0.5985475455313346Q-0.094,0.646 -0.044,0.646L0.14800000000000002,0.646Q0.198,0.646 0.21364627333025615,0.5985111157124647L0.43835372666974387,-0.08351111571246472Q0.454,-0.131 0.4669576670365895,-0.08270819049808878L0.6790423329634104,0.7077081904980888Q0.692,0.756 0.7353269477340335,0.7310445276531915L1.0566730522659666,0.5459554723468085Q1.1,0.521 1.08264309570698,0.4741092986471418L0.6683569042930201,-0.6451092986471417Q0.651,-0.692 0.6067622009032232,-0.7153027279749219L0.34023779909677687,-0.8556972720250781Q0.296,-0.879 0.2801886116991581,-0.8315658350974743L0.0648113883008419,-0.1854341649025257Q0.049,-0.138 0.033651737338923154,-0.18558603611656044L-0.17465173733892314,-0.8314139638834396Q-0.19,-0.879 -0.2342248089534837,-0.8556726282443163L-0.5097751910465164,-0.7103273717556837Q-0.554,-0.687 -0.5705940788382895,-0.6398339470857628Z"/></g></svg>`;

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const e = escapeHtml;

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

const CSS = `
:root { color-scheme: dark; --bg: #060608; --card: #0d0e10; --ink: #f6f6f5; --soft: #d2d2d5; --muted: #a9a9b0;
  --line: #ffffff24; --line-strong: #ffffff40; --hot: #ff4b30; --ok: #93d9b6;
  --mono: ui-monospace, "SFMono-Regular", Consolas, "Liberation Mono", monospace; }
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--ink);
  font: 500 15px/1.5 Onest, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; letter-spacing: -0.015em; }
main { max-width: 1120px; margin: 0 auto; padding: max(20px, env(safe-area-inset-top)) max(clamp(16px, 4vw, 48px), env(safe-area-inset-right)) 32px max(clamp(16px, 4vw, 48px), env(safe-area-inset-left)); }
a { color: inherit; text-decoration-color: var(--line-strong); text-underline-offset: 3px; }
a:hover { color: var(--hot); }
a:focus-visible { outline: 2px solid #ff765f; outline-offset: 3px; }
h1, h2, p { margin: 0; }
.label, th, .meta, .foot, .notice { font: 500 11px/1.35 var(--mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
header { display: flex; align-items: center; gap: 12px; padding-bottom: 18px; border-bottom: 1px solid var(--line); }
.wordmark { display: flex; align-items: center; gap: 0.4em; font-weight: 730; font-size: 24px; letter-spacing: -0.06em; line-height: 1; }
.mark { width: 1.25em; height: 1.3em; flex: none; }
header .meta { margin-left: auto; text-align: right; }
.title { padding: 24px 0 14px; }
.title h1 { font-weight: 560; font-size: clamp(24px, 4vw, 40px); letter-spacing: -0.045em; line-height: 1.1; overflow-wrap: anywhere; }
.title p { margin-top: 10px; color: var(--soft); overflow-wrap: anywhere; }
.notice { padding: 10px 0; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); text-transform: none; letter-spacing: 0.01em; color: var(--soft); }
.notice b { color: var(--ink); font-weight: 600; text-transform: uppercase; letter-spacing: 0.08em; margin-right: 6px; }
.notice.raw { border-top-color: var(--hot); border-bottom-color: var(--hot); color: var(--ink); }
.notice.raw b { color: var(--hot); }
.stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); margin-top: 22px; border-top: 1px solid var(--line); }
.stat { padding: 16px 18px 18px; border-bottom: 1px solid var(--line); min-width: 0; }
.stat + .stat { border-left: 1px solid var(--line); }
.stat:first-child { padding-left: 0; }
.stat-value { display: block; margin-top: 8px; font-weight: 470; font-size: clamp(28px, 4vw, 46px); line-height: 1; letter-spacing: -0.06em; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.stat-note { display: block; margin-top: 6px; font-size: 13px; color: var(--soft); overflow-wrap: anywhere; }
.stat-note.expected { padding-left: 8px; border-left: 2px dashed var(--line-strong); font: 500 12px/1.4 var(--mono); color: var(--muted); }
section > p.note { margin-top: 10px; font-size: 13px; color: var(--soft); }
.stat.hot .stat-value { color: var(--hot); }
.stat.hot { border-bottom-color: var(--hot); box-shadow: inset 0 -1px var(--hot); }
section { margin-top: 30px; }
section > h2 { font: 500 12px/1.2 var(--mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--soft); padding-bottom: 10px; border-bottom: 1px solid var(--line); }
.strip { display: block; width: 100%; height: 72px; margin-top: 14px; }
.strip .hit { fill: #e8e8ea; } .strip .warmup { fill: #7d7d86; } .strip .unmeasured { fill: #ffffff2e; }
.strip .compaction { fill: #8fa7bf; } .strip .nocompare { fill: none; stroke: #a9a9b0; stroke-width: 1; stroke-dasharray: 2 2; }
.strip .partial { fill: #ffffff59; stroke: #e8e8ea; stroke-width: 1; stroke-dasharray: 3 2; }
.strip .break { fill: var(--hot); } .strip .break-bg { fill: #ff4b3030; } .strip .base { fill: var(--line-strong); }
.axis { display: flex; justify-content: space-between; gap: 12px; margin-top: 6px; }
.legend { display: flex; flex-wrap: wrap; gap: 6px 16px; margin-top: 10px; }
.legend span::before { content: ""; display: inline-block; width: 9px; height: 9px; margin-right: 6px; vertical-align: -1px; background: #e8e8ea; }
.legend .l-break::before { background: var(--hot); } .legend .l-warm::before { background: #7d7d86; } .legend .l-un::before { background: #ffffff2e; }
.legend .l-comp::before { background: #8fa7bf; } .legend .l-nocmp::before { background: none; border: 1px dashed #a9a9b0; }
.legend .l-part::before { background: #ffffff59; border: 1px dashed #e8e8ea; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
th { text-align: left; font-weight: 500; padding: 12px 12px 8px 0; border-bottom: 1px solid var(--line); }
td { padding: 12px 12px 12px 0; border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: anywhere; }
th.num, td.num { text-align: right; white-space: nowrap; }
table.breaks tr:has(+ .excerpt-row) td { border-bottom: 0; padding-bottom: 4px; }
.excerpt-row td { padding-top: 0; }
.excerpt-row .excerpt { margin-top: 0; }
td.path, td code { font: 500 13px/1.4 var(--mono); letter-spacing: 0; }
td.kind b { font-weight: 600; }
td .note { display: block; margin-top: 4px; font-size: 13px; color: var(--soft); }
.hot-text { color: var(--hot); }
.unknown { color: var(--muted); }
.excerpt { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 10px; }
.excerpt pre { margin: 4px 0 0; padding: 10px 12px; background: var(--card); border: 1px solid var(--line); font: 12.5px/1.55 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; color: var(--soft); }
.kinds { display: flex; flex-wrap: wrap; gap: 8px 22px; margin-top: 12px; }
.kinds div { font-size: 14px; color: var(--soft); }
.kinds b { color: var(--ink); font-weight: 600; }
ul.heal { margin: 12px 0 0; padding: 0; list-style: none; }
ul.heal li { padding: 6px 0; color: var(--soft); border-bottom: 1px solid var(--line); }
.empty { margin-top: 12px; color: var(--soft); }
.foot { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px 20px; margin-top: 36px; padding-top: 14px; border-top: 1px solid var(--line); }
.foot a { color: var(--ink); }
@media (max-width: 700px) {
  header .meta { display: none; }
  .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stat:nth-child(odd) { padding-left: 0; border-left: 0; }
  .stat:nth-child(even) { padding-right: 0; }
  table.breaks thead { display: none; }
  table.breaks, table.breaks tbody, table.breaks tr, table.breaks td { display: block; width: 100%; }
  table.breaks tr { padding: 12px 0; border-bottom: 1px solid var(--line); }
  table.breaks td { display: flex; justify-content: space-between; gap: 12px; padding: 3px 0; border: 0; text-align: right; }
  table.breaks td.num { text-align: right; }
  table.breaks td::before { content: attr(data-label); flex: none; text-align: left; font: 500 11px/1.6 var(--mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
  table.breaks td > * { min-width: 0; overflow-wrap: anywhere; }
  table.breaks td.kind { display: block; text-align: left; }
  table.breaks td.kind::before { display: block; }
  table.breaks tr.excerpt-row { padding-top: 0; }
  table.breaks .excerpt-row td { display: block; text-align: left; }
  table.breaks .excerpt-row td::before { content: none; }
  .excerpt { grid-template-columns: 1fr; }
}
@media print {
  :root { color-scheme: light; --bg: #ffffff; --card: #f5f5f4; --ink: #111114; --soft: #33333a; --muted: #5c5c66; --line: #00000026; --line-strong: #00000045; --hot: #d1301a; }
  body { font-size: 11pt; }
  main { max-width: none; padding: 0; }
  .mark .mark-hex { fill: #111114; }
  .strip .hit { fill: #55555e; } .strip .warmup { fill: #a0a0a8; } .strip .unmeasured { fill: #d6d6da; }
  .strip .compaction { fill: #6f8aa6; } .strip .partial { fill: #c4c4ca; stroke: #55555e; }
  .legend span::before { background: #55555e; }
  .stat.hot { box-shadow: none; }
  tr, .excerpt, .stat { break-inside: avoid; }
  a { text-decoration: none; }
}
`;

function stat(label: string, value: string, note: string | null, hot: boolean, extra: string | null = null): string {
  return `<div class="stat${hot ? " hot" : ""}"><span class="label">${e(label)}</span><span class="stat-value">${e(value)}</span>${
    note ? `<span class="stat-note">${e(note)}</span>` : ""
  }${extra ? `<span class="stat-note expected">${e(extra)}</span>` : ""}</div>`;
}

function barTitle(b: ShareTurnBar): string {
  const rate =
    b.state === "nocompare"
      ? "not compared"
      : b.hitRate === null
        ? b.state === "warmup"
          ? "warm-up"
          : "no usage reported"
        : b.state === "partial"
          ? `~${Math.round(b.hitRate * 100)}% hit · incomplete generation, partial counters`
          : `${Math.round(b.hitRate * 100)}% hit`;
  // A04: a warm-up or unmeasured turn can also be an incomplete generation; say so on every state.
  const incomplete = b.incomplete && b.state !== "partial" ? " · incomplete generation" : "";
  return `Turn ${b.turn} · ${b.label} · ${rate}${incomplete}`;
}

const LEGEND: Array<[ShareTurnBar["state"], string, string]> = [
  ["hit", "", "Cache hit"],
  ["break", "l-break", "Break"],
  ["compaction", "l-comp", "Compaction (expected)"],
  ["warmup", "l-warm", "Warm-up"],
  ["nocompare", "l-nocmp", "Not compared"],
  ["partial", "l-part", "Incomplete generation"],
  ["unmeasured", "l-un", "No usage"],
];

function turnStrip(m: ShareModel): string {
  if (m.bars.length === 0) return `<p class="empty">No turns recorded.</p>`;
  const W = 10;
  const H = 60;
  const rects = m.bars
    .map((b, i) => {
      const x = i * W + 1;
      const w = W - 2;
      const h =
        b.hitRate === null ? (b.state === "warmup" || b.state === "nocompare" ? 14 : 6) : Math.max(3, Math.round(b.hitRate * (H - 4)));
      const cls = b.state;
      const bg = b.state === "break" ? `<rect class="break-bg" x="${x}" y="0" width="${w}" height="${H}"/>` : "";
      return `<g><title>${e(barTitle(b))}</title>${bg}<rect class="${cls}" x="${x}" y="${H - h}" width="${w}" height="${h}"/></g>`;
    })
    .join("");
  const breaks = m.bars.filter((b) => b.state === "break").map((b) => b.turn);
  const aria = `${m.bars.length} turns; cache breaks at ${breaks.length > 0 ? `turn ${breaks.join(", ")}` : "no turn"}`;
  const first = m.bars[0].turn;
  const last = m.bars[m.bars.length - 1].turn;
  return (
    `<svg class="strip" viewBox="0 0 ${m.bars.length * W} ${H + 1}" preserveAspectRatio="none" role="img" aria-label="${e(aria)}">` +
    `${rects}<rect class="base" x="0" y="${H}" width="${m.bars.length * W}" height="1"/></svg>` +
    `<div class="axis label"><span>Turn ${first}</span><span>Bar height = cache hit rate</span><span>Turn ${last}</span></div>` +
    `<div class="legend label">${LEGEND.filter(([state]) => state === "hit" || state === "break" || m.bars.some((b) => b.state === state))
      .map(([, cls, text]) => `<span${cls ? ` class="${cls}"` : ""}>${text}</span>`)
      .join("")}</div>`
  );
}

function breaksTable(m: ShareModel): string {
  if (m.breaks.length === 0) return `<p class="empty">No cache breaks in this session.</p>`;
  const rows = m.breaks
    .map((b) => {
      const where =
        (b.locationNote ? `<span class="unknown">${e(b.locationNote)}</span>` : b.jsonPath ? `<code>${e(b.jsonPath)}</code>` : "–") +
        (b.baselineInferred ? `<span class="note">${e(INFERRED_SHORT)}</span>` : "");
      const note =
        (b.note ? `<span class="note">${e(b.note)}</span>` : "") +
        b.qualifiers.map((q) => `<span class="note">${e(q)}</span>`).join("");
      const kindName = b.knownKind ? e(b.label) : `<code>${e(b.kind)}</code>`;
      let excerpt = "";
      if (m.excerptsIncluded) {
        excerpt = b.excerpt
          ? `<div class="excerpt"><div><span class="label">Before</span><pre>${e(b.excerpt.prev)}</pre></div><div><span class="label">After</span><pre>${e(b.excerpt.curr)}</pre></div></div>`
          : `<span class="note">Turn ${b.turn}: ${e(b.excerptNote ?? "no excerpt")}</span>`;
        if (b.excerpt) {
          const source = b.excerptSourceNote ? `<span class="note">${e(b.excerptSourceNote)}</span>` : "";
          excerpt = `<span class="label">Raw excerpt, not scrubbed</span>${source}${excerpt}`;
        }
      }
      return (
        `<tr><td class="num" data-label="Turn">${b.turn}</td>` +
        `<td class="kind" data-label="What broke"><b>${kindName}</b>${note}</td>` +
        `<td class="num" data-label="Byte">${b.byteOffset === null ? "–" : fmtInt(b.byteOffset)}</td>` +
        `<td class="path" data-label="JSON path">${where}</td>` +
        `<td class="num${b.tokens === null ? " unknown" : ""}" data-label="Re-read">${e(b.tokensText)}</td>` +
        `<td class="num ${b.costUnknown ? "unknown" : "hot-text"}" data-label="Cost">${e(b.costText)}</td></tr>` +
        (excerpt ? `<tr class="excerpt-row"><td colspan="6">${excerpt}</td></tr>` : "")
      );
    })
    .join("");
  return (
    `<table class="breaks"><thead><tr><th class="num">Turn</th><th>What broke</th><th class="num">Byte</th><th>JSON path</th>` +
    `<th class="num">Re-read</th><th class="num">Cost</th></tr></thead><tbody>${rows}</tbody></table>`
  );
}

export function renderHtml(m: ShareModel): string {
  const scope = [m.providers.join(", "), m.models.join(", ")].filter(Boolean).join(" · ") || "No turns";
  const when = [m.turnCount === 1 ? "1 turn" : `${m.turnCount} turns`, m.span ? `over ${m.span}` : "", m.day ? `on ${m.day}` : ""]
    .filter(Boolean)
    .join(" ");
  const kinds =
    m.kinds.length > 0
      ? `<div class="kinds">${m.kinds
          .map((k) => `<div><b>${e(k.label)}</b> ×${k.count} · ${[k.lostText, k.tokensText, ...k.qualifiers].map(e).join(" · ")}</div>`)
          .join("")}</div>`
      : "";
  const heal =
    m.healNotes.length > 0
      ? `<section><h2>Request healing (--heal)</h2><ul class="heal">${m.healNotes
          .map((h) => `<li>Turn ${h.turn}: ${e(h.notes.join(", "))}</li>`)
          .join("")}</ul></section>`
      : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="dark light">
<title>kvdiff cache report · ${e(scope)}</title>
<style>${CSS}</style>
</head>
<body>
<main>
<header>
<div class="wordmark">${CW_MARK}<span>kvdiff</span></div>
<span class="label">by CydeWork Labs</span>
<span class="meta">Cache report${m.day ? ` · ${e(m.day)}` : ""}</span>
</header>
<div class="title">
<span class="label">Prompt-cache session report</span>
<h1>${e(scope)}</h1>
<p>${e(when)}</p>
</div>
${
  m.redacted
    ? `<p class="notice"><b>Redacted</b>${e(m.redactionNote.replace(/^Redacted share[,.]\s*/, ""))}</p>`
    : `<p class="notice raw" role="note"><b>Raw prompt excerpts</b>${e(m.redactionNote.replace(/^Not fully redacted:\s*/, ""))}</p>`
}
<div class="stats">
${stat("Cache hit rate", m.hitRate, m.hitRateNote, false)}
${stat("Cache breaks", String(m.breakCount), (m.breakCount === 1 ? "1 turn re-read its prefix" : `${m.breakCount} turns re-read their prefix`) + (m.compactionCount > 0 ? ` · ${m.compactionCount} context ${m.compactionCount === 1 ? "compaction" : "compactions"}, expected` : ""), m.breakCount > 0)}
${stat("Spend", m.spend.value, m.spend.note, false)}
${stat("Lost to misses", m.lost.value, m.lost.note, m.lostIsMoney, m.compactionRecache === null ? null : `+ ${m.compactionRecache} compaction re-cache (expected)`)}
</div>
<section><h2>Turns</h2>${turnStrip(m)}${
  m.possibleCompactionTurns.length > 0
    ? `<p class="note">Possible compactions: ${e(possibleCompactionsText(m.possibleCompactionTurns))}.</p>`
    : ""
}${
  m.unreliableBaselineTurns.length > 0
    ? `<p class="note">No reliable comparison turn: ${e(unreliableBaselineText(m))}.</p>`
    : ""
}${m.incompleteNote !== null ? `<p class="note">${e(m.incompleteNote)}</p>` : ""}${
  m.usageConflicts.length > 0 ? `<p class="note">Provider counters disagree: ${e(usageConflictsText(m))}.</p>` : ""
}</section>
<section><h2>Cache breaks</h2>${kinds}${breaksTable(m)}</section>
${heal}
<footer class="foot">
<span>Made with <a href="${BACKLINK_URL}">kvdiff</a> by CydeWork Labs · <a href="${BACKLINK_URL}">${BACKLINK_TEXT}</a></span>
<span>Prices as of ${e(m.pricingAsOf)} · kvdiff v${e(m.version)}</span>
</footer>
</main>
</body>
</html>
`;
}
