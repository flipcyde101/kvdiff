import { StringDecoder } from "node:string_decoder";
import type { ProviderKind, TokenUsage } from "../types.js";
import {
  createAnthropicUsageAccumulator,
  type StreamOutcome,
  type UsageAccumulator,
} from "../providers/anthropic.js";
import { createOpenAiUsageAccumulator } from "../providers/openai.js";
import { createGeminiUsageAccumulator } from "../providers/gemini.js";
import { ResponseIdTracker } from "../providers/response-id.js";

const MAX_SSE_BUFFER_CHARS = 4 * 1024 * 1024;

export class SseTeeParser {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private readonly events: unknown[] = [];
  private readonly onEvent?: (event: unknown) => void;
  private readonly onDone?: () => void;

  constructor(onEvent?: (event: unknown) => void, onDone?: () => void) {
    this.onEvent = onEvent;
    this.onDone = onDone;
  }

  push(chunk: Buffer): void {
    this.buffer += this.decoder.write(chunk);
    this.drainCompleteFrames();
    if (this.buffer.length > MAX_SSE_BUFFER_CHARS) {
      // Guard against unbounded memory growth on malformed streams without blank-line separators
      this.buffer = this.buffer.slice(-65_536);
    }
  }

  finish(): unknown[] {
    this.buffer += this.decoder.end();
    this.drainCompleteFrames();
    if (this.buffer.trim().length > 0) {
      this.parseFrame(this.buffer);
      this.buffer = "";
    }
    return this.events;
  }

  private drainCompleteFrames(): void {
    let match: RegExpExecArray | null;
    const sep = /\r?\n\r?\n/;
    while ((match = sep.exec(this.buffer)) !== null) {
      const frame = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      this.parseFrame(frame);
    }
  }

  private parseFrame(frame: string): void {
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const joined = dataLines.join("\n").trim();
    if (joined === "[DONE]") {
      this.onDone?.();
      return;
    }
    if (!joined) return;
    try {
      const parsed = JSON.parse(joined);
      if (this.onEvent) {
        this.onEvent(parsed);
      } else {
        this.events.push(parsed);
      }
    } catch {
      // Ignore partial or non-JSON keepalive data frames
    }
  }
}

export function createUsageAccumulator(provider: ProviderKind): UsageAccumulator {
  if (provider === "anthropic") return createAnthropicUsageAccumulator();
  if (provider === "gemini") return createGeminiUsageAccumulator();
  return createOpenAiUsageAccumulator();
}

/**
 * O(1)-memory SSE tee parser that feeds each JSON frame straight into the provider's
 * incremental usage accumulator and discards text delta objects immediately.
 */
export class StreamingUsageSseParser {
  private readonly accumulator: UsageAccumulator;
  private readonly parser: SseTeeParser;
  private readonly ids = new ResponseIdTracker();

  constructor(provider: ProviderKind) {
    this.accumulator = createUsageAccumulator(provider);
    this.parser = new SseTeeParser(
      (ev) => {
        this.accumulator.push(ev);
        this.ids.push(ev);
      },
      () => this.accumulator.markDone()
    );
  }

  /** First provider response ID seen in the stream (see providers/response-id.ts). */
  get responseId(): string | null {
    return this.ids.responseId;
  }

  push(chunk: Buffer): void {
    this.parser.push(chunk);
  }

  /** The number of choices the request asked for (OpenAI n); see UsageAccumulator.expectChoices. */
  expectChoices(n: number): void {
    this.accumulator.expectChoices?.(n);
  }

  finishUsage(): TokenUsage {
    return this.finish().usage;
  }

  /** Usage plus how the provider ended the stream (terminal event, provider error). */
  finish(): { usage: TokenUsage; outcome: StreamOutcome } {
    this.parser.finish();
    return { usage: this.accumulator.finish(), outcome: this.accumulator.outcome() };
  }
}
