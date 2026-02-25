import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/nodeOnlyGuard.test.ts"],
    coverage: {
      enabled: true,
      provider: "v8",
      reporter: ["text", "json-summary"],
      reportsDirectory: "coverage/node-only",
      include: ["src/utils/nodeOnlyGuard.ts"],
      thresholds: {
        lines: 93,
        functions: 93,
        branches: 93,
        statements: 93,
      },
    },
  },
});
