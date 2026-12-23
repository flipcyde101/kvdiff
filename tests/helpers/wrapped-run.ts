import { join } from "node:path";
import { vi } from "vitest";
import { main } from "../../src/cli.js";
import type { Cleanups } from "./cleanup.js";
import { withTimeout } from "./http.js";

export const sseFrame = (obj: unknown) => `event: ${(obj as { type: string }).type}\ndata: ${JSON.stringify(obj)}\n\n`;

/** A complete Anthropic stream whose prompt was `cacheRead` cached and `input` uncached tokens. */
export const anthropicStream = (cacheRead: number, input: number) =>
  [
    sseFrame({ type: "message_start", message: { usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0, output_tokens: 1 } } }),
    sseFrame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }),
    sseFrame({ type: "message_stop" }),
  ].join("");

/**
 * Source of a program for `kvdiff -- node -e`: `calls` runs with send(messages, extraHeaders), which
 * sends one streamed request through the proxy and waits for its end. The program then exits at once.
 */
export const clientProgram = (calls: string) => `
  const http = require("node:http");
  const base = new URL(process.env.ANTHROPIC_BASE_URL);
  const send = (messages, extra) => new Promise((resolve, reject) => {
    const req = http.request({ host: base.hostname, port: base.port, method: "POST", path: "/v1/messages",
      headers: Object.assign({ "content-type": "application/json", "anthropic-version": "2023-06-01" }, extra) }, (res) => {
      res.on("data", () => {});
      res.on("end", resolve);
    });
    req.on("error", reject);
    req.end(JSON.stringify({ model: "claude-sonnet-4-5", stream: true, system: "sys", messages }));
  });
  (async () => {
    ${calls}
    process.exit(0);
  })().catch(() => process.exit(1));
`;

/** Run kvdiff around that program with its database in `dir`; returns its exit code and what it wrote to stderr. */
export async function wrappedRun(cleanups: Cleanups, dir: string, upstreamUrl: string, gates: string[], program: string) {
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  const prevExit = process.exitCode;
  cleanups.push(() => {
    process.exitCode = prevExit;
  });
  await withTimeout(
    main(
      ["--db", join(dir, "kv.db"), "--upstream-anthropic", upstreamUrl, ...gates, "--", process.execPath, "-e", program],
      { ...process.env, KVDIFF_HOME: dir, ANTHROPIC_BASE_URL: "" }
    ),
    30_000,
    "the wrapped run"
  );
  const code = process.exitCode;
  process.exitCode = prevExit;
  return { code, stderr: stderr.join("") };
}
