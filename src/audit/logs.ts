import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { estimateCost } from "../pricing.js";
import type { TokenUsage } from "../types.js";

export type LogSourceKind = "claude" | "codex";

interface NormalizedLogRow {
  timestampMs: number;
  model: string;
  streamKey: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Undefined when the log line carries no 5m bucket (as opposed to a reported 0). */
  cacheWrite5mTokens?: number;
  /** Undefined when the log line carries no 1h bucket. */
  cacheWrite1hTokens?: number;
  outputTokens: number;
  totalPromptTokens: number;
}

export interface LogAuditCauseSummary {
  events: number;
  /** Previously cached prefix tokens that were not read back: max(0, min(prev, curr) - cacheReads). */
  lostTokens: number;
  estimatedWastedUsd: number;
}

export interface LogAuditLossExample {
  /** Prefix tokens the previous request had cached that this one did not read. */
  lostPrefixTokens: number;
  /** All uncached prompt tokens of this request, including content new since the previous one. */
  uncachedTokens: number;
  idleSeconds: number;
  fromModel: string;
  toModel: string;
  prevPromptTokens: number;
  promptTokens: number;
  cachedReadTokens: number;
  cause: string;
}

export interface LogAuditSourceReport {
  source: LogSourceKind;
  filesScanned: number;
  requests: number;
  streams: number;
  totalPromptTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Cache-write tokens billed at the 5m rate after reconciling the TTL split with the total. */
  cacheWrite5mTokens: number;
  /** Cache-write tokens billed at the 1h rate after reconciling the TTL split with the total. */
  cacheWrite1hTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  weightedCacheHitRate: number;
  estimatedInputCostUsd: number;
  estimatedCacheReadCostUsd: number;
  estimatedCacheWriteCostUsd: number;
  estimatedUncachedInputCostUsd: number;
  /** Requests whose cost rests on an assumption (e.g. an inferred cache-write TTL split). */
  costUncertainRequests: number;
  followupsChecked: number;
  lostEvents: number;
  /** Sum of lost prefix tokens: max(0, min(previousPrompt, currentPrompt) - cacheReads) per loss. */
  lostTokens: number;
  /** Total uncached prompt tokens on the loss events, new content included (reported separately). */
  lostEventUncachedInputTokens: number;
  estimatedWastedUsd: number;
  byCause: Record<string, LogAuditCauseSummary>;
  worstLosses: LogAuditLossExample[];
}

export interface LogAuditReport {
  schemaVersion: 1;
  generatedAt: string;
  sources: LogAuditSourceReport[];
}

function collectJsonlFiles(targetPath: string, out: string[]): void {
  if (!existsSync(targetPath)) return;
  let st;
  try {
    st = statSync(targetPath);
  } catch {
    return;
  }
  if (st.isFile()) {
    if (targetPath.toLowerCase().endsWith(".jsonl")) out.push(targetPath);
    return;
  }
  if (!st.isDirectory()) return;
  let entries;
  try {
    entries = readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(targetPath, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFiles(full, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
      out.push(full);
    }
  }
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function optNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function parseClaudeLogs(files: string[]): NormalizedLogRow[] {
  const seen = new Map<string, NormalizedLogRow>();

  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.includes('"usage"')) continue;
      let d: Record<string, unknown>;
      try {
        d = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (d.type !== "assistant") continue;
      const msg = d.message as Record<string, unknown> | undefined;
      if (!msg || typeof msg !== "object") continue;
      const usage = msg.usage as Record<string, unknown> | undefined;
      const model = typeof msg.model === "string" ? msg.model : "";
      if (!usage || !model.toLowerCase().startsWith("claude")) continue;

      const ts = parseTimestampMs(d.timestamp);
      if (ts === null) continue;

      const cr = num(usage.cache_read_input_tokens);
      const cw = num(usage.cache_creation_input_tokens);
      const inp = num(usage.input_tokens);
      const total = cr + cw + inp;
      if (total === 0) continue;

      const cc = (usage.cache_creation as Record<string, unknown> | undefined) ?? {};
      const w5 = optNum(cc.ephemeral_5m_input_tokens);
      const w1 = optNum(cc.ephemeral_1h_input_tokens);
      const streamKey = `${file}::${String(d.agentId ?? "")}::${Boolean(d.isSidechain)}`;
      const dedupeKey = `${String(msg.id ?? "")}::${String(d.requestId ?? "")}::${streamKey}`;

      const row: NormalizedLogRow = {
        timestampMs: ts,
        model,
        streamKey,
        inputTokens: inp,
        cacheReadTokens: cr,
        cacheWriteTokens: cw,
        cacheWrite5mTokens: w5,
        cacheWrite1hTokens: w1,
        outputTokens: num(usage.output_tokens),
        totalPromptTokens: total,
      };

      const prev = seen.get(dedupeKey);
      if (prev) {
        row.timestampMs = prev.timestampMs;
      }
      seen.set(dedupeKey, row);
    }
  }

  return [...seen.values()];
}

function parseCodexLogs(files: string[]): NormalizedLogRow[] {
  const seen = new Set<string>();
  const rows: NormalizedLogRow[] = [];

  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    let currentModel = "gpt-5-codex";
    for (const line of text.split(/\r?\n/)) {
      const head = line.slice(0, 400);
      if (head.includes('"turn_context"')) {
        try {
          const d = JSON.parse(line) as { payload?: { model?: string } };
          if (typeof d.payload?.model === "string" && d.payload.model.trim()) {
            currentModel = d.payload.model.trim();
          }
        } catch {
          // ignore malformed line
        }
        continue;
      }
      if (!head.includes('"token_count"')) continue;
      let d: Record<string, unknown>;
      try {
        d = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const payload = d.payload as Record<string, unknown> | undefined;
      const info = payload?.info as Record<string, unknown> | undefined;
      if (!info) continue;

      const last = info.last_token_usage as Record<string, unknown> | undefined;
      const tot = info.total_token_usage as Record<string, unknown> | undefined;
      if (!last || !tot) continue;

      const ts = parseTimestampMs(d.timestamp);
      if (ts === null) continue;

      const prompt = num(last.input_tokens);
      if (prompt === 0) continue;

      const dedupeKey = `${file}::${num(tot.input_tokens)}:${num(tot.cached_input_tokens)}:${num(tot.output_tokens)}:${num(tot.total_tokens)}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const cr = Math.min(prompt, num(last.cached_input_tokens));
      const cw = num(last.cache_write_input_tokens);
      rows.push({
        timestampMs: ts,
        model: currentModel,
        streamKey: file,
        inputTokens: Math.max(0, prompt - cr),
        cacheReadTokens: cr,
        cacheWriteTokens: cw,
        outputTokens: num(last.output_tokens),
        totalPromptTokens: prompt,
      });
    }
  }

  return rows;
}

function rowUsage(r: NormalizedLogRow): TokenUsage {
  return {
    inputTokens: r.inputTokens,
    cacheReadTokens: r.cacheReadTokens,
    cacheWriteTokens: r.cacheWriteTokens,
    cacheWrite5mTokens: r.cacheWrite5mTokens,
    cacheWrite1hTokens: r.cacheWrite1hTokens,
    outputTokens: r.outputTokens,
    totalPromptTokens: r.totalPromptTokens,
  };
}

function summarizeSource(
  source: LogSourceKind,
  filesScanned: number,
  rows: NormalizedLogRow[],
  minPromptTokens: number
): LogAuditSourceReport {
  const provider = source === "claude" ? "anthropic" : "openai";
  const streams = new Map<string, NormalizedLogRow[]>();

  let totalPromptTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let cacheWrite5mTokens = 0;
  let cacheWrite1hTokens = 0;
  let uncachedInputTokens = 0;
  let outputTokens = 0;
  let estimatedCacheReadCostUsd = 0;
  let estimatedCacheWriteCostUsd = 0;
  let estimatedUncachedInputCostUsd = 0;
  let costUncertainRequests = 0;

  for (const r of rows) {
    totalPromptTokens += r.totalPromptTokens;
    cacheReadTokens += r.cacheReadTokens;
    cacheWriteTokens += r.cacheWriteTokens;
    uncachedInputTokens += r.inputTokens;
    outputTokens += r.outputTokens;

    const est = estimateCost(r.model, rowUsage(r), 0, { provider, atMs: r.timestampMs });
    cacheWrite5mTokens += est.billedCacheWrite5mTokens;
    cacheWrite1hTokens += est.billedCacheWrite1hTokens;
    if (est.uncertain) costUncertainRequests++;
    estimatedCacheReadCostUsd += est.cacheReadCostUsd;
    estimatedCacheWriteCostUsd += est.cacheWriteCostUsd;
    estimatedUncachedInputCostUsd += est.inputCostUsd;

    const list = streams.get(r.streamKey) ?? [];
    list.push(r);
    streams.set(r.streamKey, list);
  }

  let followupsChecked = 0;
  let lostEvents = 0;
  let lostTokens = 0;
  let lostEventUncachedInputTokens = 0;
  let estimatedWastedUsd = 0;
  const byCause: Record<string, LogAuditCauseSummary> = {};
  const examples: LogAuditLossExample[] = [];

  for (const list of streams.values()) {
    list.sort((a, b) => a.timestampMs - b.timestampMs);
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const curr = list[i];
      if (prev.totalPromptTokens < minPromptTokens) continue;
      // Skip compaction / prompt shrinkage (>20% drop)
      if (curr.totalPromptTokens < 0.8 * prev.totalPromptTokens) continue;

      followupsChecked++;
      if (curr.cacheReadTokens < 0.5 * prev.totalPromptTokens) {
        const gapSec = Math.max(0, (curr.timestampMs - prev.timestampMs) / 1000);
        // Only the prefix the previous request could have cached is lost; growth is new content.
        const lost = Math.max(0, Math.min(prev.totalPromptTokens, curr.totalPromptTokens) - curr.cacheReadTokens);
        const uncached = Math.max(0, curr.totalPromptTokens - curr.cacheReadTokens);
        const cause =
          prev.model !== curr.model
            ? "MODEL_CHANGED"
            : gapSec >= 3600
              ? "IDLE_OVER_1H"
              : gapSec >= 300
                ? "IDLE_5M_TO_60M"
                : "RAPID_SAME_MODEL_MISS";

        const lossEst = estimateCost(curr.model, { ...rowUsage(curr), outputTokens: 0 }, prev.totalPromptTokens, {
          provider,
          atMs: curr.timestampMs,
        });

        lostEvents++;
        lostTokens += lost;
        lostEventUncachedInputTokens += uncached;
        estimatedWastedUsd += lossEst.wastedUsd;
        const entry = byCause[cause] ?? { events: 0, lostTokens: 0, estimatedWastedUsd: 0 };
        entry.events += 1;
        entry.lostTokens += lost;
        entry.estimatedWastedUsd += lossEst.wastedUsd;
        byCause[cause] = entry;

        examples.push({
          lostPrefixTokens: lost,
          uncachedTokens: uncached,
          idleSeconds: Math.round(gapSec),
          fromModel: prev.model,
          toModel: curr.model,
          prevPromptTokens: prev.totalPromptTokens,
          promptTokens: curr.totalPromptTokens,
          cachedReadTokens: curr.cacheReadTokens,
          cause,
        });
      }
    }
  }

  examples.sort((a, b) => b.lostPrefixTokens - a.lostPrefixTokens);

  return {
    source,
    filesScanned,
    requests: rows.length,
    streams: streams.size,
    totalPromptTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    uncachedInputTokens,
    outputTokens,
    weightedCacheHitRate: totalPromptTokens > 0 ? cacheReadTokens / totalPromptTokens : 0,
    estimatedInputCostUsd: estimatedCacheReadCostUsd + estimatedCacheWriteCostUsd + estimatedUncachedInputCostUsd,
    estimatedCacheReadCostUsd,
    estimatedCacheWriteCostUsd,
    estimatedUncachedInputCostUsd,
    costUncertainRequests,
    followupsChecked,
    lostEvents,
    lostTokens,
    lostEventUncachedInputTokens,
    estimatedWastedUsd,
    byCause,
    worstLosses: examples.slice(0, 5),
  };
}

export interface AuditLogsOptions {
  claudeDir?: string;
  codexDir?: string;
  /** Optional single path (file or directory) to scan for both Claude and Codex logs. */
  path?: string;
  /** Minimum previous prompt size in tokens to count a follow-up prefix loss (default: 10,000). */
  minPromptTokens?: number;
}

export function auditLocalLogs(options: AuditLogsOptions = {}): LogAuditReport {
  const home = homedir();
  const minPromptTokens = options.minPromptTokens ?? 10_000;
  const sources: LogAuditSourceReport[] = [];

  if (options.path) {
    const files: string[] = [];
    collectJsonlFiles(options.path, files);
    const claudeRows = parseClaudeLogs(files);
    const codexRows = parseCodexLogs(files);
    if (claudeRows.length > 0 || codexRows.length === 0) {
      sources.push(summarizeSource("claude", files.length, claudeRows, minPromptTokens));
    }
    if (codexRows.length > 0) {
      sources.push(summarizeSource("codex", files.length, codexRows, minPromptTokens));
    }
  } else {
    const claudeDir = options.claudeDir ?? join(home, ".claude", "projects");
    const codexDir = options.codexDir ?? join(home, ".codex", "sessions");

    const claudeFiles: string[] = [];
    collectJsonlFiles(claudeDir, claudeFiles);
    if (claudeFiles.length > 0 || options.claudeDir !== undefined) {
      sources.push(summarizeSource("claude", claudeFiles.length, parseClaudeLogs(claudeFiles), minPromptTokens));
    }

    const codexFiles: string[] = [];
    collectJsonlFiles(codexDir, codexFiles);
    if (codexFiles.length > 0 || options.codexDir !== undefined) {
      sources.push(summarizeSource("codex", codexFiles.length, parseCodexLogs(codexFiles), minPromptTokens));
    }
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    sources,
  };
}

export function formatLogAuditReport(report: LogAuditReport): string {
  if (report.sources.length === 0) {
    return "[kvdiff] No Claude Code (~/.claude/projects) or Codex (~/.codex/sessions) JSONL logs found.";
  }

  const lines: string[] = ["[kvdiff] Offline Prompt-Cache Log Audit (list-rate USD estimates)"];
  for (const s of report.sources) {
    const hitPct = (s.weightedCacheHitRate * 100).toFixed(2);
    lines.push("");
    lines.push(
      `=== ${s.source.toUpperCase()} (${s.requests.toLocaleString("en-US")} requests across ${s.filesScanned} files) ===`
    );
    lines.push(
      `  Prompt tokens: ${s.totalPromptTokens.toLocaleString("en-US")} | Cache hit: ${hitPct}% | Cache write: ${s.cacheWriteTokens.toLocaleString("en-US")} tok`
    );
    lines.push(
      `  Est. input spend: $${s.estimatedInputCostUsd.toFixed(2)} (read $${s.estimatedCacheReadCostUsd.toFixed(2)}, write $${s.estimatedCacheWriteCostUsd.toFixed(2)}, uncached $${s.estimatedUncachedInputCostUsd.toFixed(2)})`
    );
    lines.push(
      `  Prefix losses: ${s.lostEvents} of ${s.followupsChecked} follow-ups (${s.lostTokens.toLocaleString("en-US")} lost prefix tok, ${s.lostEventUncachedInputTokens.toLocaleString("en-US")} uncached input tok, est. -$${s.estimatedWastedUsd.toFixed(2)})`
    );
    const causeEntries = Object.entries(s.byCause).sort((a, b) => b[1].lostTokens - a[1].lostTokens);
    for (const [cause, info] of causeEntries) {
      lines.push(
        `    - ${cause}: ${info.events} events, ${info.lostTokens.toLocaleString("en-US")} tok (est. -$${info.estimatedWastedUsd.toFixed(2)})`
      );
    }
    if (s.byCause.RAPID_SAME_MODEL_MISS?.events) {
      lines.push(
        `  Tip: ${s.byCause.RAPID_SAME_MODEL_MISS.events} rapid same-model misses (<5m) are prime candidates for live byte-diff debugging via \`kvdiff -- <agent>\`.`
      );
    }
  }
  return lines.join("\n");
}
