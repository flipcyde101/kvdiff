import { describe, it, expect, afterEach, vi } from "vitest";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessTokenFilePath, latestAccessTokenFilePath, main } from "../src/cli.js";

/** GET with an explicit Host header and optional bearer token. */
function get(port: number, path: string, token?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: `127.0.0.1:${port}` };
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c.toString("utf8")));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

interface Running {
  lines: string[];
  port: number;
  stop: () => Promise<void>;
}

/** Start `kvdiff serve` in-process with a captured log and a controllable TTY answer. */
async function startServe(home: string, interactive: boolean): Promise<Running> {
  const lines: string[] = [];
  let release!: () => void;
  const shutdown = new Promise<void>((r) => (release = r));
  let ready!: () => void;
  const started = new Promise<void>((r) => (ready = r));
  const run = main(["serve", "--port", "0", "--db", ":memory:"], { ...process.env, KVDIFF_HOME: home }, {
    log: (msg) => {
      lines.push(msg);
      if (msg.includes("Waterfall UI")) ready();
    },
    untilShutdown: () => shutdown,
    isInteractive: () => interactive,
  });
  await started;
  const m = /Listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(lines.join("\n"));
  if (!m) throw new Error(`no listening line in ${lines.join("\n")}`);
  return {
    lines,
    port: Number(m[1]),
    stop: async () => {
      release();
      await run;
    },
  };
}

describe("N1/N2: the UI credential stays out of captured output and each instance owns its token file", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
    process.exitCode = undefined;
  });
  const home = () => {
    const d = mkdtempSync(join(tmpdir(), "kvdiff-tok-"));
    dirs.push(d);
    return d;
  };

  it("serve with captured (non-TTY) output prints no token, only the per-port token file, which works", async () => {
    const dir = home();
    const s = await startServe(dir, false);
    try {
      const file = accessTokenFilePath({ KVDIFF_HOME: dir }, s.port);
      expect(file).toBe(join(dir, `ui-token-${s.port}`));
      const token = readFileSync(file, "utf8").trim();
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const out = s.lines.join("\n");
      expect(out).not.toContain(token);
      expect(out).not.toMatch(/\?token=[A-Za-z0-9_-]{20,}/);
      expect(out).toContain(file);
      expect((await get(s.port, "/__kvdiff/api/sessions", token)).status).toBe(200);
    } finally {
      await s.stop();
    }
  });

  it("serve on an interactive terminal prints the sign-in link with the token", async () => {
    const dir = home();
    const s = await startServe(dir, true);
    try {
      const token = readFileSync(accessTokenFilePath({ KVDIFF_HOME: dir }, s.port), "utf8").trim();
      expect(s.lines.join("\n")).toContain(`http://127.0.0.1:${s.port}/?token=${token}`);
    } finally {
      await s.stop();
    }
  });

  it("two instances sharing KVDIFF_HOME keep separate token files; each removes only its own (both stop orders)", async () => {
    for (const order of ["a-first", "b-first"] as const) {
      const dir = home();
      const a = await startServe(dir, false);
      const b = await startServe(dir, false);
      const env = { KVDIFF_HOME: dir };
      const fileA = accessTokenFilePath(env, a.port);
      const fileB = accessTokenFilePath(env, b.port);
      const tokA = readFileSync(fileA, "utf8").trim();
      const tokB = readFileSync(fileB, "utf8").trim();
      expect(tokA).not.toBe(tokB);
      // ui-token names the most recently started instance
      expect(readFileSync(latestAccessTokenFilePath(env), "utf8").trim()).toBe(tokB);
      const [first, second] = order === "a-first" ? [a, b] : [b, a];
      const [firstFile, secondFile] = order === "a-first" ? [fileA, fileB] : [fileB, fileA];
      await first.stop();
      expect(existsSync(firstFile)).toBe(false);
      expect(existsSync(secondFile)).toBe(true);
      const secondTok = readFileSync(secondFile, "utf8").trim();
      expect((await get(second.port, "/__kvdiff/api/sessions", secondTok)).status).toBe(200);
      await second.stop();
      expect(readdirSync(dir).filter((f) => f.startsWith("ui-token"))).toEqual([]);
    }
  });

  async function runWrap(dir: string, interactive: boolean): Promise<{ stderr: string; seenToken: string }> {
    const stderr: string[] = [];
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
    // The wrapped command copies the live token file it finds, as an automation script would.
    const child = [
      "const fs=require('fs'),p=require('path');const d=process.argv[1];",
      "const f=fs.readdirSync(d).find(n=>/^ui-token-\\d+$/.test(n));",
      "fs.writeFileSync(p.join(d,'seen.txt'), f ? fs.readFileSync(p.join(d,f),'utf8') : 'none');",
    ].join("");
    try {
      await main(["--db", join(dir, "k.db"), "--", process.execPath, "-e", child, dir], { ...process.env, KVDIFF_HOME: dir }, {
        isInteractive: () => interactive,
      });
    } finally {
      errSpy.mockRestore();
    }
    return { stderr: stderr.join(""), seenToken: readFileSync(join(dir, "seen.txt"), "utf8").trim() };
  }

  it("wrap mode with captured stderr (CI) prints no credential, writes the token file for automation, removes it after", async () => {
    const dir = home();
    const { stderr, seenToken } = await runWrap(dir, false);
    expect(process.exitCode).toBe(0);
    expect(seenToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(stderr).not.toContain(seenToken);
    expect(stderr).not.toMatch(/\?token=[A-Za-z0-9_-]{20,}/);
    expect(stderr).toMatch(/ui-token-\d+/);
    expect(readdirSync(dir).filter((f) => f.startsWith("ui-token"))).toEqual([]);
  });

  it("wrap mode on an interactive terminal prints the sign-in link", async () => {
    const dir = home();
    const { stderr, seenToken } = await runWrap(dir, true);
    expect(stderr).toContain(`?token=${seenToken}`);
  });
});
