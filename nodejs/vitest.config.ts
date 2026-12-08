import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Several integration tests intentionally replace process env and Mongoose
    // model methods. Keep file execution isolated to prevent cross-file races.
    fileParallelism: false,
    testTimeout: 15_000,
    include: ["tests/**/*.test.ts"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.runtime/**",
      "**/public/**",
      "**/prisma/**",
    ],
    coverage: {
      reportsDirectory: "coverage/full-suite",
    },
  },
});
