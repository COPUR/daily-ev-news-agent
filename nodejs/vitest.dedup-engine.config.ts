import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "tests/dedupEngineDomain.test.ts",
      "tests/dedupEngineService.test.ts",
      "tests/den199EvNewsSourceDedupRecoveryGuard.test.ts",
    ],
    coverage: {
      enabled: true,
      provider: "v8",
      reporter: ["text", "json-summary"],
      reportsDirectory: "coverage/dedup-engine",
      include: [
        "src/services/dedupEngine/domain.ts",
        "src/services/dedupEngine/service.ts",
        "src/services/dedupEngine/sourceDedupRecoveryGuard.ts",
      ],
      thresholds: {
        lines: 95,
        functions: 95,
        branches: 85,
        statements: 95,
      },
    },
  },
});
