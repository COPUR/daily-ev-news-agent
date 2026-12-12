import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Several integration tests intentionally replace process env and Mongoose
    // model methods. Keep file execution isolated to prevent cross-file races.
    fileParallelism: false,
    testTimeout: 30_000,
    include: ["tests/**/*.test.ts"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.runtime/**",
      "**/public/**",
      "**/prisma/**",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      reportsDirectory: "coverage/full-suite",
      include: ["src/**/*.ts"],
      exclude: [
        "src/scripts/**",
        "src/**/types.ts",
        "src/**/ports.ts",
        "src/types/**",
      ],
      thresholds: {
        lines: 85,
        statements: 85,
      },
    },
  },
});
