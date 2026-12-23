import { describe, expect, it } from "vitest";
import { compareCodeUnits, stripTrailingSlashes } from "../src/strings.js";

describe("compareCodeUnits", () => {
  it("orders like the default sort, whatever the locale", () => {
    const names = ["b", "a", "B", "a10", "a2", "é", "z", "", "a", "_", "\u{1F600}", "\uFF5E"];
    expect([...names].sort(compareCodeUnits)).toEqual([...names].sort());
  });
});

describe("stripTrailingSlashes", () => {
  it("removes only the slashes at the end", () => {
    for (const [text, expected] of [["", ""], ["/", ""], ["///", ""], ["/v1", "/v1"], ["/v1/", "/v1"], ["/v1//", "/v1"], ["//gw//v1//", "//gw//v1"], ["http://h:1/", "http://h:1"], ["/v1/ ", "/v1/ "], ["/v1/\n", "/v1/\n"]]) {
      expect(stripTrailingSlashes(text), JSON.stringify(text)).toBe(expected);
      expect(stripTrailingSlashes(text), JSON.stringify(text)).toBe(text.replace(/\/+$/, ""));
    }
  });

  it("stays fast on a long run of slashes that is not at the end", () => {
    const text = `${"/".repeat(200_000)}x`;
    const started = performance.now();
    expect(stripTrailingSlashes(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
