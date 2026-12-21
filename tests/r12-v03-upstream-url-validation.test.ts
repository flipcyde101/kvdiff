import { afterEach, describe, expect, it, vi } from "vitest";
import { main, parseArgs } from "../src/cli.js";
import { createProxyServer } from "../src/proxy/server.js";
import { KvStore } from "../src/store.js";

/*
 * Neon round 6 V03: `--upstream-local ""` (an unset `--upstream-local "$LOCAL_URL"`) was accepted,
 * and a blank local upstream counts as none, so OpenAI-compatible traffic meant for a local server,
 * prompts and auth headers included, went to https://api.openai.com. Blank or malformed values of
 * the other --upstream-* flags started a listener that failed every request with HTTP 500. Every
 * upstream, from a flag, from the environment wrap mode reads, or given to createProxyServer, must
 * be an http or https URL with a host; anything else is refused before anything listens.
 */

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

const FLAGS = ["--upstream-anthropic", "--upstream-openai", "--upstream-gemini", "--upstream-local"] as const;
const BAD = ["", "   ", "localhost:8080", "127.0.0.1:8080", "ftp://example.com", "file:///etc/passwd", "http://", "not a url"];

describe("V03: --upstream-* values are validated at startup", () => {
  it("refuses blank and malformed values on every flag", () => {
    for (const flag of FLAGS) {
      for (const bad of BAD) {
        expect(() => parseArgs(["serve", flag, bad]), `${flag} ${JSON.stringify(bad)}`).toThrow(new RegExp(`Invalid ${flag}`));
      }
    }
  });

  it("refuses them in wrap mode too", () => {
    expect(() => parseArgs(["--upstream-local", "", "--", "my-agent"])).toThrow(/Invalid --upstream-local/);
  });

  it("the CLI exits 1 with invalid_arguments under --json, before anything listens", async () => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void out.push(line));
    await main(["serve", "--json", "--upstream-local", ""], {});
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out[0])).toMatchObject({ error: "invalid_arguments", message: expect.stringMatching(/Invalid --upstream-local/) });
  });

  it("refuses a malformed base URL inherited from the environment in wrap mode", () => {
    for (const [name, flag] of [
      ["OPENAI_BASE_URL", "--upstream-openai"],
      ["OPENAI_API_BASE", "--upstream-openai"],
      ["ANTHROPIC_BASE_URL", "--upstream-anthropic"],
      ["GOOGLE_GEMINI_BASE_URL", "--upstream-gemini"],
      ["GEMINI_API_BASE_URL", "--upstream-gemini"],
    ] as const) {
      expect(() => parseArgs(["--", "agent"], { [name]: "localhost:9999" }), name).toThrow(new RegExp(name));
      void flag;
    }
  });

  it("createProxyServer refuses them too", async () => {
    const store = new KvStore(":memory:");
    try {
      for (const key of ["upstreamAnthropic", "upstreamOpenAi", "upstreamGemini", "upstreamLocal"] as const) {
        await expect(createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s", [key]: "" })).rejects.toThrow(/http or https URL/);
        await expect(createProxyServer({ store, port: 0, heal: false, defaultSessionId: "s", [key]: "localhost:8080" })).rejects.toThrow(/http or https URL/);
      }
    } finally {
      store.close();
    }
  });

  it("control: valid URLs parse unchanged, and an empty environment variable is still no upstream", () => {
    const parsed = parseArgs([
      "serve",
      "--upstream-anthropic", "https://api.anthropic.com",
      "--upstream-openai", "http://127.0.0.1:9000/v1",
      "--upstream-gemini", "https://generativelanguage.googleapis.com",
      "--upstream-local", "http://[::1]:8080",
    ]);
    expect(parsed.upstreamAnthropic).toBe("https://api.anthropic.com");
    expect(parsed.upstreamOpenAi).toBe("http://127.0.0.1:9000/v1");
    expect(parsed.upstreamGemini).toBe("https://generativelanguage.googleapis.com");
    expect(parsed.upstreamLocal).toBe("http://[::1]:8080");
    const wrapped = parseArgs(["--", "agent"], { OPENAI_BASE_URL: "", ANTHROPIC_BASE_URL: "", GOOGLE_GEMINI_BASE_URL: "" });
    expect(wrapped.upstreamOpenAi).toBeUndefined();
    expect(wrapped.upstreamAnthropic).toBeUndefined();
    expect(wrapped.upstreamGemini).toBeUndefined();
    expect(parseArgs(["--", "agent"], { OPENAI_BASE_URL: "http://127.0.0.1:1234/v1" }).upstreamOpenAi).toBe("http://127.0.0.1:1234/v1");
  });
});
