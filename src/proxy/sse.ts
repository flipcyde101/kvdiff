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
  /** Lines of the frame being read; a blank line dispatches it. */
  private frameLines: string[] = [];
  /** No decoded text seen yet, so a leading BOM is still to be stripped. */
  private atStreamStart = true;
  private readonly events: unknown[] = [];
  private readonly onEvent?: (event: unknown) => void;
  private readonly onDone?: () => void;

  constructor(onEvent?: (event: unknown) => void, onDone?: () => void) {
    this.onEvent = onEvent;
    this.onDone = onDone;
  }

  push(chunk: Buffer): void {
    this.append(this.decoder.write(chunk));
    this.drainCompleteFrames(false);
    const pending = this.buffer.length + this.frameLines.reduce((n, line) => n + line.length + 1, 0);
    if (pending > MAX_SSE_BUFFER_CHARS) {
      // Guard against unbounded memory growth on malformed streams without blank-line separators
      this.frameLines = [];
      this.buffer = this.buffer.slice(-65_536);
    }
  }

  finish(): unknown[] {
    this.append(this.decoder.end());
    this.drainCompleteFrames(true);
    if (this.buffer.length > 0) {
      this.frameLines.push(this.buffer);
      this.buffer = "";
    }
    if (this.frameLines.length > 0) {
      this.parseFrame(this.frameLines);
      this.frameLines = [];
    }
    return this.events;
  }

  private append(text: string): void {
    if (this.atStreamStart && text.length > 0) {
      this.atStreamStart = false;
      // The SSE format is UTF-8 and a leading byte order mark is ignored; left in
      // place it would hide the first frame's `data:` field name.
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }
    this.buffer += text;
  }

  /**
   * Consume every complete line. A line ends at CRLF, LF or a lone CR (all three
   * are SSE line terminators, and upstreams and intermediaries use each of them);
   * a blank line dispatches the frame. A CR at the very end of the buffered text
   * is held back unless finishing, because the next chunk may start with the LF
   * of a CRLF pair, which is one terminator rather than a blank line.
   */
  private drainCompleteFrames(finishing: boolean): void {
    for (;;) {
      const cr = this.buffer.indexOf("\r");
      const lf = this.buffer.indexOf("\n");
      const idx = cr === -1 ? lf : lf === -1 ? cr : Math.min(cr, lf);
      if (idx === -1) return;
      if (this.buffer[idx] === "\r" && idx === this.buffer.length - 1 && !finishing) return;
      const line = this.buffer.slice(0, idx);
      const width = this.buffer[idx] === "\r" && this.buffer[idx + 1] === "\n" ? 2 : 1;
      this.buffer = this.buffer.slice(idx + width);
      if (line === "") {
        this.parseFrame(this.frameLines);
        this.frameLines = [];
      } else {
        this.frameLines.push(line);
      }
    }
  }

  private parseFrame(frame: string[]): void {
    const dataLines: string[] = [];
    for (const line of frame) {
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
