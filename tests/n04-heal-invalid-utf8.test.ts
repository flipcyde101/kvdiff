import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { healRequestPayload } from "../src/heal/canonicalize.js";
import { JsonSpanError, stringUnitOffsets } from "../src/heal/json-spans.js";
import type { TurnRecord } from "../src/types.js";

/**
 * N04: healing edits byte ranges it finds by walking a string's UTF-8 bytes next to its decoded
 * text. A body that is not valid UTF-8 decodes to replacement characters, so the two walks stop
 * agreeing and an edit lands on other bytes than the ones that were compared. Such a body is never
 * edited: it is forwarded byte for byte.
 */

/** `<lead>ab`: 0xE9 opens a 3-byte sequence but two ASCII bytes follow (Latin-1 "éab"). */
const BROKEN = Buffer.from([0xe9, 0x61, 0x62]);

/**
 * An Anthropic request whose system text is `<prefix>\nCurrent time: <clock>\n\nAt 18:00 the shop
 * closes.`. With five broken sequences in the prefix, a byte walk that trusts the lead bytes ends
 * up ten code units ahead of the decoded text: exactly on the second `18:00`.
 */
function request(prefix: Buffer, clock: string): Buffer {
  return Buffer.concat([
    Buffer.from('{"model":"claude-sonnet-4-5","max_tokens":5,"system":"'),
    prefix,
    Buffer.from(`\\nCurrent time: ${clock}\\n\\nAt 18:00 the shop closes.","messages":[{"role":"user","content":"hi"}]}`),
  ]);
}

const pin = (curr: Buffer, baseline: Buffer) =>
  healRequestPayload("anthropic", curr, {
    operation: "anthropic.messages",
    sortTools: false,
    healTimestamps: true,
    // The store keeps a body as text, decoded the lossy way.
    baselineBody: baseline.toString("utf8"),
  });

describe("N04: a body that is not valid UTF-8 is never edited", () => {
  it("does not rewrite another 18:00 when broken bytes come before the clock line", () => {
    const prefix = Buffer.concat([BROKEN, BROKEN, BROKEN, BROKEN, BROKEN]);
    const curr = request(prefix, "18:00");
    const res = pin(curr, request(prefix, "09:00"));
    expect(res.body.toString("latin1")).toContain("At 18:00 the shop closes.");
    expect(res.body.equals(curr)).toBe(true);
    expect(res.body).toBe(curr);
    expect(res.changes).toEqual([]);
    expect(res.skipped).toBe("body is not valid UTF-8");
  });

  it.each([
    ["a lone continuation byte", [0x80]],
    ["a lead byte at the end of the string", [0x41, 0xe2]],
    ["a truncated 4-byte sequence", [0xf0, 0x9f, 0x98]],
    ["an overlong encoding", [0xc0, 0xaf]],
    ["an encoded surrogate", [0xed, 0xa0, 0x80]],
    ["a code point past U+10FFFF", [0xf4, 0x90, 0x80, 0x80]],
    ["a byte that is never valid", [0xff]],
  ])("skips every heal for %s, with all heal options on", (_name, bytes) => {
    const curr = request(Buffer.from(bytes), "18:00");
    const tools = Buffer.from(',"tools":[{"name":"zeta","input_schema":{}},{"name":"alpha","input_schema":{}}]}');
    const withTools = Buffer.concat([curr.subarray(0, curr.length - 1), tools]);
    const res = healRequestPayload("anthropic", withTools, {
      operation: "anthropic.messages",
      sortTools: true,
      cacheKey: "kvdiff-s",
      healTimestamps: true,
      baselineBody: request(Buffer.from(bytes), "09:00").toString("utf8"),
    });
    expect(res.body).toBe(withTools);
    expect(res.changes).toEqual([]);
    expect(res.skipped).toBe("body is not valid UTF-8");
  });

  it("control: valid multi-byte text before the clock line is still pinned at the right bytes", () => {
    // 2-, 3- and 4-byte characters, raw and escaped, so every branch of the byte walk is used.
    const prefix = Buffer.from("caf\u00e9 \u2713 \ud83d\ude00 \\u00e9 \\ud83d\\ude00 \\n");
    const curr = request(prefix, "18:00");
    const res = pin(curr, request(prefix, "09:00"));
    expect(res.changes).toEqual(["pinned volatile system timestamp to baseline"]);
    expect(res.body.equals(request(prefix, "09:00"))).toBe(true);
  });
});

describe("N04: stringUnitOffsets", () => {
  const offsetsOf = (inner: Buffer) => {
    const buf = Buffer.concat([Buffer.from('"'), inner, Buffer.from('"')]);
    return stringUnitOffsets(buf, { start: 0, end: buf.length });
  };

  it("gives one offset per decoded UTF-16 code unit, plus the closing quote", () => {
    for (const text of ["", "plain", "caf\u00e9", "\u2713 ok", "\ud83d\ude00!", 'q\\"\\n\\u00e9\\ud83d\\ude00', "\u0080\u07ff\u0800\uffff\ud800\udc00\udbff\udfff"]) {
      const inner = Buffer.from(text, "utf8");
      const decoded = JSON.parse(`"${text}"`) as string;
      expect(offsetsOf(inner), text).toHaveLength(decoded.length + 1);
    }
  });

  it.each([
    ["a lone continuation byte", [0x61, 0x80, 0x62]],
    ["a lead byte followed by ASCII", [0xe9, 0x61, 0x62]],
    ["a sequence cut off by the closing quote", [0x61, 0xe2, 0x82]],
    ["an overlong 2-byte encoding", [0xc1, 0xbf]],
    ["an overlong 3-byte encoding", [0xe0, 0x80, 0x80]],
    ["an encoded surrogate", [0xed, 0xa0, 0x80]],
    ["an overlong 4-byte encoding", [0xf0, 0x80, 0x80, 0x80]],
    ["a code point past U+10FFFF", [0xf4, 0x90, 0x80, 0x80]],
    ["a lead byte past F4", [0xf5, 0x80, 0x80, 0x80]],
  ])("throws on %s instead of returning offsets that do not match the text", (_name, bytes) => {
    expect(() => offsetsOf(Buffer.from(bytes))).toThrow(JsonSpanError);
  });
});

describe("N04: the proxy forwards a body that is not valid UTF-8 byte for byte", () => {
  const stops: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (stops.length) await stops.pop()!();
  });

  it("with --heal, --heal-cache-key and --heal-timestamps on, and records why", async () => {
    const seen: Buffer[] = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push(Buffer.concat(chunks));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: `msg_${seen.length}`, type: "message", role: "assistant", content: [], stop_reason: "end_turn", usage: { input_tokens: 9_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const addr = upstream.address();
    if (!addr || typeof addr === "string") throw new Error("bad addr");
    stops.push(() => new Promise<void>((r) => upstream.close(() => r())));
    const store = new KvStore(":memory:");
    stops.push(async () => store.close());
    const recorded: TurnRecord[] = [];
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: true,
      healCacheKey: true,
      healTimestamps: true,
      defaultSessionId: "s",
      upstreamAnthropic: `http://127.0.0.1:${addr.port}`,
      onTurnRecorded: (t) => recorded.push(t),
    });
    stops.push(() => proxy.close());
    const prefix = Buffer.concat([BROKEN, BROKEN, BROKEN, BROKEN, BROKEN]);
    const send = async (body: Buffer) => {
      const res = await fetch(`${proxy.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" }, body: new Uint8Array(body) });
      await res.text();
      const want = seen.length;
      for (let i = 0; i < 300 && recorded.length < want; i++) await new Promise((r) => setTimeout(r, 10));
    };
    const first = request(prefix, "09:00");
    const second = request(prefix, "18:00");
    await send(first);
    await send(second);
    expect(seen).toHaveLength(2);
    expect(seen[0].equals(first)).toBe(true);
    expect(seen[1].equals(second)).toBe(true);
    expect(recorded[1].healed).toBe(false);
    expect(recorded[1].healChanges).toEqual(["heal skipped: body is not valid UTF-8"]);
  });
});
