import { describe, it, expect } from "vitest";
import { SseTeeParser, StreamingUsageSseParser } from "../src/proxy/sse.js";

function collect(chunks: Buffer[]): { events: unknown[]; done: number } {
  const events: unknown[] = [];
  let done = 0;
  const parser = new SseTeeParser(
    (ev) => events.push(ev),
    () => done++
  );
  for (const chunk of chunks) parser.push(chunk);
  parser.finish();
  return { events, done };
}

describe("SSE line endings and BOM", () => {
  it("parses CR-only line endings (a valid SSE line terminator)", () => {
    const payload = 'data: {"n":1}\r\rdata: {"n":2}\r\rdata: [DONE]\r\r';
    const { events, done } = collect([Buffer.from(payload, "utf8")]);
    expect(events).toEqual([{ n: 1 }, { n: 2 }]);
    expect(done).toBe(1);
  });

  it("ignores a leading UTF-8 BOM so the first frame is not lost", () => {
    const payload = '\uFEFFdata: {"n":1}\n\ndata: {"n":2}\n\n';
    const { events } = collect([Buffer.from(payload, "utf8")]);
    expect(events).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("handles CRLF split across chunks without treating it as a blank line", () => {
    // The \r ends one chunk and its \n starts the next: that is one line
    // ending, not an empty line, so both data lines belong to one frame.
    const { events } = collect([
      Buffer.from('data: {"n":\r', "utf8"),
      Buffer.from("\ndata: 1}\r\n\r\n", "utf8"),
    ]);
    expect(events).toEqual([{ n: 1 }]);
  });

  it("handles mixed CR, LF and CRLF terminators, byte by byte", () => {
    const payload = 'event: ping\rdata: {"n":1}\n\r\ndata: {"n":2}\r\n\r\ndata: [DONE]\n\n';
    const buf = Buffer.from(payload, "utf8");
    const chunks = [...buf].map((b) => Buffer.from([b]));
    const { events, done } = collect(chunks);
    expect(events).toEqual([{ n: 1 }, { n: 2 }]);
    expect(done).toBe(1);
  });

  it("records usage and terminal state from a CR-only OpenAI stream", () => {
    const parser = new StreamingUsageSseParser("openai");
    parser.push(
      Buffer.from(
        'data: {"id":"chatcmpl-1","choices":[{"index":0,"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":80}}}\r\r' +
          "data: [DONE]\r\r",
        "utf8"
      )
    );
    const { usage, outcome } = parser.finish();
    expect(usage.totalPromptTokens).toBe(100);
    expect(usage.cacheReadTokens).toBe(80);
    expect(usage.outputTokens).toBe(5);
    expect(outcome.terminal).toBe(true);
    expect(parser.responseId).toBe("chatcmpl-1");
  });
});
