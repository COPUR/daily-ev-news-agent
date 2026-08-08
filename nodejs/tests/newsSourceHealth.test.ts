import { describe, expect, it } from "vitest";
import { summarizeSourceHealthLogs } from "../src/services/newsSources/health.js";

describe("news source health", () => {
  it("counts an error and completion log in one run as one failed attempt", () => {
    const result = summarizeSourceHealthLogs([
      { runId: "run-1", level: "info", message: "Source completed with errors: Green", payload: { outcome: "failed", errorsCount: 1 } },
      { runId: "run-1", level: "error", message: "[Green] Could not fetch list page" },
    ]);

    expect(result).toMatchObject({ successCount: 0, failedCount: 1, errorCount: 1, successRate: 0 });
  });

  it("does not treat a legacy success completion as successful when its run contains an error", () => {
    const result = summarizeSourceHealthLogs([
      { runId: "legacy-run", level: "info", message: "Source ingested: Green", payload: { signalAcceptedCount: 3 } },
      { runId: "legacy-run", level: "error", message: "[Green] HTTP 403" },
      { runId: "success-run", level: "info", message: "Source ingested: Other", payload: { signalAcceptedCount: 2, signalRejectedCount: 1 } },
      { runId: "skip-run", level: "info", message: "Source skipped (not due): Other" },
    ]);

    expect(result).toMatchObject({
      successCount: 1,
      failedCount: 1,
      skippedCount: 1,
      signalAcceptedCount: 5,
      signalRejectedCount: 1,
      successRate: 0.5,
      lastError: "[Green] HTTP 403",
    });
  });
});
