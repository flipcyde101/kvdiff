import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli.js";

/*
 * Neon round 3 S11: `--host fe80::1%eth0` (or `[fe80::1%eth0]`) was accepted, but no URL can
 * carry that zone as written: kvdiff printed `http://[fe80::1%eth0]:4318`, which WHATWG URL
 * parsers (browsers, Node's fetch, the SDKs) reject, and its own Host and Origin checks parse the
 * header the same way, so every request to the UI and API was refused with 403. A zoned IPv6
 * address is now refused up front, with what to use instead.
 */

describe("S11: --host refuses an IPv6 zone", () => {
  it.each(["fe80::1%eth0", "[fe80::1%eth0]", "fe80::1%12", "[fe80::1%25eth0]"])("refuses %s and says why", (host) => {
    expect(() => parseArgs(["serve", "--host", host])).toThrow(/zone/);
  });

  it.each(["[::1]", "[::]", "::1", "fe80::1", "[fe80::1]", "127.0.0.1", "localhost"])("control: keeps %s", (host) => {
    expect(parseArgs(["serve", "--host", host]).host).toBe(host);
  });
});
