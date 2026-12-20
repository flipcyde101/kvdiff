import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Several tests spawn node or the built CLI; under a full parallel run on Windows they can
    // take well over vitest's 5 s default even though each finishes in about a second alone.
    testTimeout: 30_000,
  },
});
