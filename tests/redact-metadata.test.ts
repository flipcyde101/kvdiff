import { describe, it, expect, afterEach, vi } from "vitest";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KvStore } from "../src/store.js";
import { createProxyServer, describeUpstreamForLog } from "../src/proxy/server.js";
import { main, sessionLabelForCommand, sessionLabelForRun } from "../src/cli.js";

const ARG_MARK = "PRIVARG_confidential_client_instructions_41c2";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") return reject(new Error("no addr"));
      srv.close(() => resolve(addr.port));
    });
  });
}

describe("H6: wrapped command arguments and upstream URLs are not retained", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it("N7: run labels add a 4-character run id to the executable, never arguments", () => {
    expect(sessionLabelForRun(["claude", "-p", ARG_MARK], "run-1a2b3c4d")).toBe("claude #3c4d");
    expect(sessionLabelForRun(["claude", "--resume"], "run-ffff0000")).not.toBe(sessionLabelForRun(["claude"], "run-ffff0001"));
    expect(sessionLabelForRun([], "run-00000abc")).toBe("wrapped command #0abc");
  });

  it("labels a session with the executable name only", () => {
    expect(sessionLabelForCommand(["claude", "-p", ARG_MARK])).toBe("claude");
    expect(sessionLabelForCommand(["C:\\Users\\someone\\bin\\claude.exe", "--model", "x"])).toBe("claude");
    expect(sessionLabelForCommand(["/home/someone/.local/bin/codex", ARG_MARK])).toBe("codex");
    expect(sessionLabelForCommand(["gemini.CMD"])).toBe("gemini");
    expect(sessionLabelForCommand(["npx", "@scope/agent", ARG_MARK])).toBe("npx");
    expect(sessionLabelForCommand([])).toBe("wrapped command");
  });

  it("wrap mode stores and prints only the executable name, never argument values", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-h6-"));
    dirs.push(dir);
    const dbPath = join(dir, "kvdiff.db");
    const stderr: string[] = [];
    const stdout: string[] = [];
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      stdout.push(a.join(" "));
    });
    try {
      await main(["--db", dbPath, "--", process.execPath, "-e", "0", "--", ARG_MARK], { ...process.env, KVDIFF_HOME: dir });
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
    }
    expect(process.exitCode).toBe(0);
    const out = stderr.join("") + stdout.join("\n");
    expect(out).toContain("[kvdiff] Wrapping `node`");
    expect(out).not.toContain(ARG_MARK);

    const store = new KvStore(dbPath);
    const [session] = store.listSessions();
    store.close();
    // N7: the executable plus a short run id, so two runs of the same tool are distinguishable
    expect(session.label).toMatch(/^node #[0-9a-f]{4}$/);
    expect(session.label.slice(-4)).toBe(session.id.slice(-4));
    expect(session.command).toBe("node");
    expect(JSON.stringify(session)).not.toContain(ARG_MARK);

    const raw = new DatabaseSync(dbPath, { readOnly: true });
    const rows = raw.prepare("SELECT * FROM sessions").all();
    raw.close();
    expect(JSON.stringify(rows)).not.toContain(ARG_MARK);
  });

  it("reduces upstream URLs in logs to origin and provider label", () => {
    expect(describeUpstreamForLog("openai", "https://user:s3cret@gw.example.com:8443/v1/proxy?api-key=QSECRET#frag")).toBe(
      "openai upstream https://gw.example.com:8443"
    );
    expect(describeUpstreamForLog("gemini", "not a url ?key=QSECRET")).toBe("gemini upstream (invalid URL)");
  });

  it("the self-target refusal names the provider and origin without query credentials, userinfo or path", async () => {
    const port = await freePort();
    const store = new KvStore(":memory:");
    try {
      const err = await createProxyServer({
        store,
        port,
        heal: false,
        defaultSessionId: "s-self",
        upstreamOpenAi: `http://alice:pw-QSECRET@127.0.0.1:${port}/v1/relay?api-key=QSECRET`,
      }).then(
        (p) => {
          void p.close();
          return null;
        },
        (e: Error) => e
      );
      expect(err).not.toBeNull();
      expect(err!.message).toContain(`openai upstream http://127.0.0.1:${port}`);
      expect(err!.message).toMatch(/self-target/i);
      expect(err!.message).not.toContain("QSECRET");
      expect(err!.message).not.toContain("alice");
      expect(err!.message).not.toContain("/v1/relay");
    } finally {
      store.close();
    }
  });
});
