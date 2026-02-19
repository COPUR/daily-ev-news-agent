import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/newsDatePolicy.test.ts"],
    coverage: {
      enabled: true,
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: ["src/services/newsDatePolicy.ts"],
      thresholds: {
        lines: 95,
        functions: 95,
        branches: 95,
        statements: 95,
      },
    },
  },
});
