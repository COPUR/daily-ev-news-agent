import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/cpoTenantOrchestrator.test.ts"],
    coverage: {
      enabled: true,
      provider: "v8",
      reporter: ["text", "json-summary"],
      reportsDirectory: "coverage/cpo-engine",
      include: ["src/services/cpoPricingEngine/tenantOrchestrator.ts"],
      thresholds: {
        lines: 95,
        functions: 95,
        branches: 85,
        statements: 95,
      },
    },
  },
});
