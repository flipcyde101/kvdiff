import { describe, it, expect, afterEach } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

describe("built dist/cli.js smoke check", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs node dist/cli.js --help cleanly under Node 24 without node:sqlite resolution errors", () => {
    const cliPath = resolve(process.cwd(), "dist", "cli.js");
    const out = execFileSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
    expect(out).toContain("kvdiff v0.1.0");
    expect(out).toContain("--demo");
    expect(out).toContain("--heal");
    expect(out).toContain("--upstream-gemini");
  });

  it("wraps a child process end-to-end while preserving inherited OpenAI base query parameters and streaming SSE", async () => {
    const cliPath = resolve(process.cwd(), "dist", "cli.js");
    const workDir = mkdtempSync(join(tmpdir(), "kvdiff-cli-query-"));
    tempDirs.push(workDir);

    const firstFrame = 'event: response.created\ndata: {"type":"response.created"}\n\n';
    const lastFrame =
      'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":12,"input_tokens_details":{"cached_tokens":4},"output_tokens":3}}}\n\n';
    const seen: Array<{ method?: string; url?: string; body: Buffer; headers: http.IncomingHttpHeaders }> = [];
    const openReplies: http.ServerResponse[] = [];

    const relay = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks), headers: req.headers });
        openReplies.push(res);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(firstFrame);
      });
    });
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const addr = relay.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock relay");
    const relayUrl = `http://127.0.0.1:${addr.port}`;

    const childScript = `
      (async () => {
        const base = process.env.OPENAI_BASE_URL.replace(/\\/$/, "");
        const res = await fetch(base + "/responses?api-version=2025-03-01&synthetic=encoded%2Fpath", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer kvdiff-synthetic-cli-only",
            "openai-beta": "responses=v1",
          },
          body: '{"model":"synthetic-openai",  "stream":true, "input":"fixture"}',
        });
        if (res.status !== 200) process.exit(2);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let text = "";
        while (!text.includes("\\n\\n")) {
          const part = await reader.read();
          if (part.done) process.exit(3);
          text += dec.decode(part.value, { stream: true });
        }
        process.stdout.write("FIRST_FRAME_VISIBLE\\n");
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          text += dec.decode(part.value, { stream: true });
        }
        text += dec.decode();
        if (!text.includes("response.completed")) process.exit(4);
      })().catch((err) => { console.error(err); process.exit(5); });
    `;

    let sawFirstFrameWhileOpen = false;
    let stdout = "";
    let stderr = "";
    try {
      const cp = spawn(
        process.execPath,
        [cliPath, "--db", join(workDir, "cli.db"), "--", process.execPath, "-e", childScript],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            OPENAI_BASE_URL: `${relayUrl}/codex?relay_route=synthetic-only&api-version=2024-10-01`,
          },
        }
      );
      cp.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
        if (!sawFirstFrameWhileOpen && stdout.includes("FIRST_FRAME_VISIBLE")) {
          sawFirstFrameWhileOpen = seen.length === 1 && !openReplies[0].writableEnded;
          for (const res of openReplies) {
            if (!res.writableEnded) res.end(lastFrame);
          }
        }
      });
      cp.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const [code] = (await once(cp, "close")) as [number | null, NodeJS.Signals | null];
      expect(code, stderr).toBe(0);
      expect(sawFirstFrameWhileOpen).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0].url).toBe(
        "/codex/responses?relay_route=synthetic-only&api-version=2025-03-01&synthetic=encoded%2Fpath"
      );
      expect(seen[0].headers.authorization).toBe("Bearer kvdiff-synthetic-cli-only");
      expect(seen[0].headers["openai-beta"]).toBe("responses=v1");
    } finally {
      relay.closeAllConnections();
      await new Promise<void>((done) => relay.close(() => done()));
    }
  });

  it("fails fast without spawning the wrapped command when a fixed port matches an inherited OpenAI base URL", async () => {
    const cliPath = resolve(process.cwd(), "dist", "cli.js");
    const workDir = mkdtempSync(join(tmpdir(), "kvdiff-cli-loop-"));
    tempDirs.push(workDir);
    const sentinelPath = join(workDir, "child-ran.txt");

    const childScript = `process.stdout.write("CHILD_EXECUTED\\n"); import("node:fs").then((fs) => fs.writeFileSync(${JSON.stringify(sentinelPath)}, "ran"));`;
    const cp = spawn(
      process.execPath,
      [cliPath, "--port", "4318", "--db", join(workDir, "loop.db"), "--", process.execPath, "-e", childScript],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          OPENAI_BASE_URL: "http://127.0.0.1:4318/v1",
        },
      }
    );

    let stdout = "";
    let stderr = "";
    cp.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    cp.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const [code] = (await once(cp, "close")) as [number | null, NodeJS.Signals | null];
    expect(code).toBe(1);
    expect(stderr).toMatch(/self-target openai upstream/i);
    expect(stdout).not.toContain("CHILD_EXECUTED");
    expect(existsSync(sentinelPath)).toBe(false);
  });
});
