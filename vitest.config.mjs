import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.mjs"],
    exclude: ["test/run-suite.mjs", "test/persona-helpers.mjs"],
    fileParallelism: false,
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      // Tests import the built dist/*.js (mapped back to src/ by source maps)
      // and web/*.mjs directly; counting only src/ dropped every in-process
      // store call and left the viewer and config unmeasured.
      include: ["src/**/*.ts", "src/**/*.tsx", "dist/**/*.js", "web/**/*.mjs"],
      exclude: ["test/**/*.mjs"],
      clean: true,
      all: true,
    },
  },
});
