const now = "2026-08-10T07:00:00.000Z";

export function createDashboardSeed() {
  return {
    sources: [{
      id: "64b000000000000000000001",
      sourceType: "scrape",
      name: "Fixture EV Source",
      enabled: true,
      priority: 40,
      pollingMinutes: 360,
      tagsJson: ["ev", "fixture"],
      configJson: {
        listUrls: ["https://fixture.example/news"],
        linkSelector: "article a",
        sameDomainOnly: true,
      },
      authConfigured: false,
      lastFetchedAt: now,
    }],
    run: {
      id: "run-e2e-latest",
      status: "partial",
      trigger: "api",
      startedAt: now,
      finishedAt: "2026-08-10T07:00:04.000Z",
      durationMs: 4000,
      itemsIngested: 3,
      itemsNormalized: 3,
      duplicatesCount: 1,
      selectedCount: 1,
      errorsCount: 1,
      correlationId: "corr-e2e",
      traceId: "trace-e2e",
    },
    proposals: [
      proposal("proposal-e2e-approve", "Repair deterministic selectors"),
      proposal("proposal-e2e-reject", "Add bounded RSS fallback"),
    ],
  };
}

function proposal(id, title) {
  return {
    id,
    runId: "run-e2e-latest",
    sourceId: "64b000000000000000000001",
    sourceName: "Fixture EV Source",
    title,
    rationale: "Fixture evidence shows a deterministic connector failure requiring reviewed remediation.",
    riskLevel: "low",
    model: "qwen3.5:latest",
    status: "proposed",
    validationSteps: ["Replay the approved HTML fixture", "Assert bounded record output"],
    governance: {
      policyVersion: "v1",
      decision: "allow_proposal",
      toolAuthority: "none",
      humanApprovalRequired: true,
      principlesApplied: ["least-authority"],
      skillsetsApplied: ["fixture-first-testing"],
      checks: [{ id: "scope.bounded", passed: true, detail: "Fixture-only implementation scope." }],
    },
    workflow: {
      state: "awaiting_human_review",
      currentStageId: "human_review",
      canApproveForSandbox: true,
      implementationRequested: false,
      stages: [
        { id: "evidence", label: "Evidence", status: "completed", detail: "Failure captured." },
        { id: "human_review", label: "Human review", status: "active", detail: "Decision required." },
      ],
      sourceContinuity: { required: true },
    },
    implementation: { status: "not_requested", requestId: null },
  };
}
