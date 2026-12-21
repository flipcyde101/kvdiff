import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSessionReport, main, parseArgs } from "../src/cli.js";
import { KvStore } from "../src/store.js";

/*
 * Neon round 6 V10: `kvdiff report ""` (an unset `$SESSION_ID`) fell back to the latest session and
 * exported it, possibly with raw excerpts of a session nobody asked for. A blank id is refused, and
 * buildSessionReport no longer reads it as "no id".
 */

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("V10: a blank session id is refused", () => {
  it("the CLI refuses it before or after the options", () => {
    for (const id of ["", "  "]) {
      expect(() => parseArgs(["report", id])).toThrow(/Invalid session id/);
      expect(() => parseArgs(["report", "--format", "md", id])).toThrow(/Invalid session id/);
    }
  });

  it("exits 1 under --json, exporting nothing", async () => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void out.push(line));
    await main(["report", "", "--json"], {});
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out[0])).toMatchObject({ error: "invalid_arguments" });
  });

  it("buildSessionReport does not fall back to the latest session for a blank id", () => {
    const store = new KvStore(":memory:");
    try {
      store.createSession({ id: "latest", label: "latest", healed: false });
      expect(buildSessionReport(store, "")).toBeNull();
      expect(buildSessionReport(store, undefined)?.session.id).toBe("latest");
      expect(buildSessionReport(store, "latest")?.session.id).toBe("latest");
    } finally {
      store.close();
    }
  });
});
