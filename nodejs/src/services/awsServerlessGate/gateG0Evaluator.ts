import crypto from "node:crypto";
import type {
  CapabilityDispositionEntry,
  CapabilityDispositionReport,
  CapabilityDispositionStatus,
  ComputeBenchmarkCandidate,
  ComputeBenchmarkThresholds,
  ComputeCandidateEvaluation,
  ComputeCandidateId,
  ComputeComparisonReport,
  CostModelWorksheet,
  CostPricingRates,
  CostScenarioBreakdown,
  CostScenarioInput,
  DddOwnershipEntry,
  DddOwnershipReport,
  EphemeralAwsReadinessCheck,
  EphemeralAwsTestReport,
  GateG0DecisionOutcome,
  GateG0EvaluationInput,
  GateG0EvaluationResult,
  LeanHttpDemoInput,
  LeanHttpDemoResult,
  ReadOnlyEpdkPilotOptions,
  ReadOnlyEpdkPilotQuery,
  ReadOnlyEpdkPilotResponse,
  ReadOnlyEpdkPilotStation,
  RestoreRollbackDrillInput,
  RestoreRollbackEvidence,
  WorkloadBaseline,
  WorkloadBaselineReport,
} from "./types.js";

const VALID_DISPOSITIONS: ReadonlySet<CapabilityDispositionStatus> = new Set([
  "port",
  "edge-alias",
  "retain",
  "companion",
  "defer",
  "retire",
]);

const LAMBDA_MAX_DIRECT_ZIP_MB = 50;
const PILOT_MAX_PAGE_LIMIT = 100;

export class GateG0ValidationError extends Error {
  readonly violations: readonly string[];

  constructor(violations: readonly string[]) {
    super(`Gate G0 validation failed: ${violations.join("; ")}`);
    this.name = "GateG0ValidationError";
    this.violations = [...violations];
  }
}

function roundUsd(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function calculateLeanHttpDemoCost(input: LeanHttpDemoInput): LeanHttpDemoResult {
  const gbSeconds = input.requests * input.memoryGb * input.durationSeconds;
  const lambdaDurationUsd = gbSeconds * input.lambdaArmGbSecondRateUsd;
  const lambdaRequestsUsd = (input.requests / 1_000_000) * input.lambdaRequestRatePerMillionUsd;
  const lambdaSubtotalUsd = lambdaDurationUsd + lambdaRequestsUsd;
  const httpApiUsd = (input.requests / 1_000_000) * input.httpApiRatePerMillionUsd;
  const leanHttpDemoSubtotalUsd = roundUsd(lambdaSubtotalUsd + httpApiUsd, 5);
  return {
    gbSeconds,
    lambdaDurationUsd,
    lambdaRequestsUsd,
    lambdaSubtotalUsd,
    httpApiUsd,
    leanHttpDemoSubtotalUsd,
  };
}

export function evaluateCapabilityDisposition(
  requiredCapabilityIds: readonly string[],
  entries: readonly CapabilityDispositionEntry[],
): CapabilityDispositionReport {
  const violations: string[] = [];
  const seen = new Set<string>();
  const countsByDisposition: Record<CapabilityDispositionStatus, number> = {
    port: 0,
    "edge-alias": 0,
    retain: 0,
    companion: 0,
    defer: 0,
    retire: 0,
  };

  for (const entry of entries) {
    if (seen.has(entry.capabilityId)) {
      violations.push(`duplicate_capability_disposition:${entry.capabilityId}`);
    }
    seen.add(entry.capabilityId);
    if (!VALID_DISPOSITIONS.has(entry.disposition)) {
      violations.push(`invalid_disposition:${entry.capabilityId}:${String(entry.disposition)}`);
    } else {
      countsByDisposition[entry.disposition] += 1;
    }
    if (!entry.targetOwner.trim() || !entry.rationale.trim()) {
      violations.push(`incomplete_capability_metadata:${entry.capabilityId}`);
    }
  }

  const omittedCapabilities = requiredCapabilityIds.filter((id) => !seen.has(id));
  for (const omitted of omittedCapabilities) {
    violations.push(`omitted_capability_disposition:${omitted}`);
  }

  if (violations.length > 0) {
    throw new GateG0ValidationError(violations);
  }

  const totalRequired = requiredCapabilityIds.length;
  const coveragePct = totalRequired === 0 ? 0 : roundUsd((seen.size / totalRequired) * 100, 2);

  return {
    totalRequired,
    totalDispositioned: seen.size,
    coveragePct,
    omittedCapabilities,
    countsByDisposition,
  };
}

export function validateWorkloadBaseline(baseline: WorkloadBaseline): WorkloadBaselineReport {
  const violations: string[] = [];

  if (!/^[a-f0-9]{64}$/i.test(baseline.manifestSha256)) {
    violations.push("invalid_workload_manifest_sha256");
  }
  if (baseline.samplingWindowDays <= 0) {
    violations.push("invalid_sampling_window_days");
  }
  if (
    baseline.synchronous.requestsPerMonth <= 0 ||
    baseline.synchronous.peakRps <= 0 ||
    baseline.synchronous.latencySloMs <= 0
  ) {
    violations.push("invalid_synchronous_workload_metrics");
  }
  if (baseline.acquisition.sourcesPerRun <= 0 || baseline.acquisition.runsPerDay <= 0) {
    violations.push("invalid_acquisition_workload_metrics");
  }
  if (baseline.content.articlesPerDay <= 0 || baseline.content.p95BodyKb <= 0) {
    violations.push("invalid_content_workload_metrics");
  }
  if (baseline.publishing.commandsPerDay <= 0 || baseline.publishing.approvalExpiryMinutes <= 0) {
    violations.push("invalid_publishing_workload_metrics");
  }
  if (baseline.cpoPricing.operators <= 0 || baseline.cpoPricing.stationsPerSnapshot <= 0) {
    violations.push("invalid_cpo_workload_metrics");
  }
  if (baseline.ai.callsPerArticle <= 0 || baseline.ai.monthlyBudgetUsd <= 0) {
    violations.push("invalid_ai_workload_metrics");
  }
  if (
    baseline.recovery.targetRpoMinutes <= 0 ||
    baseline.recovery.targetRtoMinutes <= 0 ||
    baseline.recovery.replayWindowHours <= 0
  ) {
    violations.push("invalid_recovery_objectives");
  }

  if (violations.length > 0) {
    throw new GateG0ValidationError(violations);
  }

  const estimatedMonthlyArticles = baseline.content.articlesPerDay * 30;
  const estimatedMonthlyAiCalls = estimatedMonthlyArticles * baseline.ai.callsPerArticle;

  return {
    valid: true,
    manifestSha256: baseline.manifestSha256,
    samplingWindowDays: baseline.samplingWindowDays,
    estimatedMonthlyArticles,
    estimatedMonthlyAiCalls,
  };
}

export function evaluateComputeComparison(
  thresholds: ComputeBenchmarkThresholds,
  candidates: readonly ComputeBenchmarkCandidate[],
): ComputeComparisonReport {
  const violations: string[] = [];

  for (const candidate of candidates) {
    if (candidate.id === "go-lambda-arm64" || candidate.id === "go-lambda-amd64") {
      if (candidate.zipSizeMb > LAMBDA_MAX_DIRECT_ZIP_MB) {
        violations.push(`lambda_zip_exceeds_50mb:${candidate.id}:${candidate.zipSizeMb}`);
      }
      if (candidate.cgoEnabled) {
        violations.push(`lambda_cgo_must_be_disabled:${candidate.id}`);
      }
      if (candidate.handlerBinaryName !== "bootstrap") {
        violations.push(`lambda_handler_must_be_bootstrap:${candidate.id}:${candidate.handlerBinaryName}`);
      }
    }
  }

  if (violations.length > 0) {
    throw new GateG0ValidationError(violations);
  }

  const evaluations: ComputeCandidateEvaluation[] = candidates.map((candidate) => {
    const failedThresholds: string[] = [];
    if (candidate.p95LatencyMs > thresholds.maxP95LatencyMs) failedThresholds.push("p95LatencyMs");
    if (candidate.p99LatencyMs > thresholds.maxP99LatencyMs) failedThresholds.push("p99LatencyMs");
    if (candidate.coldStartTailMs > thresholds.maxColdStartTailMs) failedThresholds.push("coldStartTailMs");
    if (candidate.errorRatePct > thresholds.maxErrorRatePct) failedThresholds.push("errorRatePct");
    if (candidate.zipSizeMb > thresholds.maxZipSizeMb) failedThresholds.push("zipSizeMb");
    if (candidate.estimatedMonthlyCostUsd > thresholds.maxMonthlyCostUsd) {
      failedThresholds.push("estimatedMonthlyCostUsd");
    }
    if (candidate.rtoMinutes > thresholds.maxRtoMinutes) failedThresholds.push("rtoMinutes");

    return {
      id: candidate.id,
      passedAllThresholds: failedThresholds.length === 0,
      failedThresholds,
      p95LatencyMs: candidate.p95LatencyMs,
      p99LatencyMs: candidate.p99LatencyMs,
      estimatedMonthlyCostUsd: candidate.estimatedMonthlyCostUsd,
    };
  });

  const arm = candidates.find((c) => c.id === "go-lambda-arm64");
  const x86 = candidates.find((c) => c.id === "go-lambda-amd64");
  const armVsX86SpeedupPct =
    arm && x86 && x86.p95LatencyMs > 0
      ? roundUsd(((x86.p95LatencyMs - arm.p95LatencyMs) / x86.p95LatencyMs) * 100, 2)
      : 0;
  const armVsX86ZipReductionPct =
    arm && x86 && x86.zipSizeMb > 0
      ? roundUsd(((x86.zipSizeMb - arm.zipSizeMb) / x86.zipSizeMb) * 100, 2)
      : 0;

  const passingGoArm = evaluations.find(
    (e) => e.id === "go-lambda-arm64" && e.passedAllThresholds,
  );
  const passingAny = evaluations
    .filter((e) => e.passedAllThresholds)
    .sort((a, b) => a.estimatedMonthlyCostUsd - b.estimatedMonthlyCostUsd);

  const recommendedCandidate: ComputeCandidateId = passingGoArm
    ? "go-lambda-arm64"
    : passingAny[0]?.id ?? "node-monolith";

  return {
    thresholds,
    candidates: evaluations,
    recommendedCandidate,
    armVsX86SpeedupPct,
    armVsX86ZipReductionPct,
  };
}

export function evaluateCostModel(
  region: string,
  pricingDate: string,
  scenarios: readonly CostScenarioInput[],
  rates: CostPricingRates,
): CostModelWorksheet {
  const violations: string[] = [];
  if (!region.trim()) violations.push("missing_cost_region");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pricingDate)) violations.push("invalid_cost_pricing_date");
  if (scenarios.length === 0) violations.push("missing_cost_scenarios");

  for (const s of scenarios) {
    if (
      s.apiRequests < 0 ||
      s.lambdaAvgMemoryGb <= 0 ||
      s.lambdaAvgDurationSec <= 0 ||
      s.asyncMessages < 0 ||
      s.dynamoReadUnitsMillions < 0 ||
      s.dynamoWriteUnitsMillions < 0 ||
      s.dynamoStorageGb < 0 ||
      s.s3AndLogGb < 0 ||
      s.modelMonthlyCostUsd < 0 ||
      s.monthlyCeilingUsd <= 0
    ) {
      violations.push(`invalid_cost_scenario_input:${s.scenarioId}`);
    }
  }

  if (violations.length > 0) {
    throw new GateG0ValidationError(violations);
  }

  const demo = calculateLeanHttpDemoCost({
    requests: 100_000,
    memoryGb: 0.125,
    durationSeconds: 0.01,
    lambdaRequestRatePerMillionUsd: rates.lambdaRequestPerMillionUsd,
    lambdaArmGbSecondRateUsd: rates.lambdaArmGbSecondUsd,
    httpApiRatePerMillionUsd: 1.0,
  });

  const breakdowns: CostScenarioBreakdown[] = scenarios.map((s) => {
    const totalInvocations = s.apiRequests + s.asyncMessages;
    const gbSeconds = totalInvocations * s.lambdaAvgMemoryGb * s.lambdaAvgDurationSec;
    const lambdaUsd = roundUsd(
      (totalInvocations / 1_000_000) * rates.lambdaRequestPerMillionUsd +
        gbSeconds * rates.lambdaArmGbSecondUsd,
    );
    const restApiUsd = (s.apiRequests / 1_000_000) * rates.restApiPerMillionUsd;
    const wafFixedUsd = rates.wafWebAclMonthlyUsd + s.wafRuleCount * rates.wafRuleMonthlyUsd;
    const wafReqUsd = (s.apiRequests / 1_000_000) * rates.wafRequestsPerMillionUsd;
    const apiAndWafUsd = roundUsd(restApiUsd + wafFixedUsd + wafReqUsd);

    const dynamoUsd =
      s.dynamoReadUnitsMillions * rates.dynamoReadPerMillionUsd +
      s.dynamoWriteUnitsMillions * rates.dynamoWritePerMillionUsd +
      s.dynamoStorageGb * rates.dynamoStoragePerGbUsd;
    const s3Usd = s.s3AndLogGb * rates.s3StoragePerGbUsd;
    const backupUsd = s.dynamoStorageGb * rates.backupPerGbUsd;
    const dataAndStorageUsd = roundUsd(dynamoUsd + s3Usd + backupUsd);

    const messagingAndWorkflowUsd = roundUsd(
      (s.asyncMessages / 1_000_000) * rates.sqsEventBridgePerMillionUsd +
        s.stepFunctionTransitionsThousands * rates.stepFunctionsPerThousandTransitionsUsd,
    );

    const natUsd = s.includeNatGateway ? rates.natGatewayMonthlyFixedUsd : 0;
    const logsUsd = s.s3AndLogGb * rates.cloudWatchLogIngestPerGbUsd;
    const observabilityAndSecurityUsd = roundUsd(logsUsd + rates.kmsSecretsMonthlyFixedUsd + natUsd);
    const fixedOverheadUsd = roundUsd(wafFixedUsd + rates.kmsSecretsMonthlyFixedUsd + natUsd);
    const modelUsd = roundUsd(s.modelMonthlyCostUsd);
    const totalMonthlyUsd = roundUsd(
      lambdaUsd +
        apiAndWafUsd +
        dataAndStorageUsd +
        messagingAndWorkflowUsd +
        observabilityAndSecurityUsd +
        modelUsd,
    );

    return {
      scenarioId: s.scenarioId,
      lambdaUsd,
      apiAndWafUsd,
      dataAndStorageUsd,
      messagingAndWorkflowUsd,
      observabilityAndSecurityUsd,
      modelUsd,
      fixedOverheadUsd,
      totalMonthlyUsd,
      monthlyCeilingUsd: s.monthlyCeilingUsd,
      withinCeiling: totalMonthlyUsd <= s.monthlyCeilingUsd,
    };
  });

  return {
    region,
    pricingDate,
    freeTierExcludedFromBaseline: true,
    leanHttpDemoSubtotalUsd: demo.leanHttpDemoSubtotalUsd,
    scenarios: breakdowns,
    allWithinCeiling: breakdowns.every((b) => b.withinCeiling),
  };
}

export function verifyDddOwnership(entries: readonly DddOwnershipEntry[]): DddOwnershipReport {
  const violations: string[] = [];
  let dualWriterCount = 0;

  for (const entry of entries) {
    if (entry.activeWriters.length > 1) {
      dualWriterCount += 1;
      violations.push(`dual_writer_forbidden:${entry.context}:${entry.activeWriters.join(",")}`);
    }
    if (entry.context === "cpo-epdk-read-projection" && !entry.shadowOnly) {
      violations.push("read_pilot_must_be_shadow_only:cpo-epdk-read-projection");
    }
    if (!entry.shadowOnly && entry.soleAuthority !== "node-mongodb") {
      violations.push(`premature_aws_authority:${entry.context}`);
    }
  }

  if (violations.length > 0) {
    throw new GateG0ValidationError(violations);
  }

  return {
    totalContexts: entries.length,
    dualWriterCount,
    soleBusinessAuthority: "node-mongodb",
    firstReadPilotContext: "cpo-epdk-read-projection",
    firstAuthorityCandidateContext: "acquisition",
  };
}

export function evaluateEphemeralAwsReadiness(
  checks: readonly EphemeralAwsReadinessCheck[],
): EphemeralAwsTestReport {
  const localChecks = checks.filter((c) => c.scope === "local_contract");
  const liveChecks = checks.filter((c) => c.scope === "live_aws_sandbox");

  const failedLocal = localChecks.filter((c) => !c.passed);
  if (failedLocal.length > 0) {
    throw new GateG0ValidationError(
      failedLocal.map((c) => `local_ephemeral_contract_failed:${c.checkId}`),
    );
  }

  const pendingLiveChecks = liveChecks.filter((c) => !c.passed).map((c) => c.checkId);
  const passedCount = checks.filter((c) => c.passed).length;

  return {
    localContractChecksPassed: localChecks.length > 0 && failedLocal.length === 0,
    liveAwsSandboxVerified: liveChecks.length > 0 && pendingLiveChecks.length === 0,
    passedCount,
    totalCount: checks.length,
    pendingLiveChecks,
  };
}

export function verifyRestoreRollbackDrill(
  input: RestoreRollbackDrillInput,
): RestoreRollbackEvidence {
  const violations: string[] = [];
  const countMatched = input.sourceRecordCount === input.restoredRecordCount && input.sourceRecordCount > 0;
  const hashMatched =
    /^[a-f0-9]{64}$/i.test(input.sourceHashSha256) &&
    input.sourceHashSha256.toLowerCase() === input.restoredHashSha256.toLowerCase();
  const withinRto = input.measuredRtoMinutes <= input.targetRtoMinutes;

  if (!countMatched) violations.push("restore_record_count_mismatch");
  if (!hashMatched) violations.push("restore_reconciliation_hash_mismatch");
  if (!input.reverseDeltaReconciled) violations.push("rollback_reverse_delta_unreconciled");
  if (!input.writerFencingProven) violations.push("rollback_writer_fencing_unproven");
  if (!withinRto) violations.push("restore_exceeded_rto_target");

  if (violations.length > 0) {
    throw new GateG0ValidationError(violations);
  }

  return {
    context: input.context,
    passed: true,
    countMatched,
    hashMatched,
    reverseDeltaReconciled: input.reverseDeltaReconciled,
    writerFencingProven: input.writerFencingProven,
    withinRto,
  };
}

export function evaluateGateG0(input: GateG0EvaluationInput): GateG0EvaluationResult {
  const violations: string[] = [];

  const capture = <T>(fn: () => T): T | null => {
    try {
      return fn();
    } catch (error) {
      if (error instanceof GateG0ValidationError) {
        violations.push(...error.violations);
        return null;
      }
      throw error;
    }
  };

  const capabilityDisposition = capture(() =>
    evaluateCapabilityDisposition(input.requiredCapabilityIds, input.capabilityEntries),
  );
  const workloadBaseline = capture(() => validateWorkloadBaseline(input.workloadBaseline));
  const computeComparison = capture(() =>
    evaluateComputeComparison(input.computeThresholds, input.computeCandidates),
  );
  const costModel = capture(() =>
    evaluateCostModel(input.costRegion, input.costPricingDate, input.costScenarios, input.costRates),
  );
  const dddOwnership = capture(() => verifyDddOwnership(input.dddOwnership));
  const ephemeralAws = capture(() => evaluateEphemeralAwsReadiness(input.ephemeralAwsChecks));
  const restoreRollback = capture(() => verifyRestoreRollbackDrill(input.restoreRollback));

  if (
    violations.length > 0 ||
    !capabilityDisposition ||
    !workloadBaseline ||
    !computeComparison ||
    !costModel ||
    !dddOwnership ||
    !ephemeralAws ||
    !restoreRollback
  ) {
    throw new GateG0ValidationError(violations);
  }

  let decision: GateG0DecisionOutcome;
  let rationale: string;
  if (
    computeComparison.recommendedCandidate !== "go-lambda-arm64" &&
    computeComparison.recommendedCandidate !== "go-lambda-amd64"
  ) {
    decision = "reject_keep_node_monolith";
    rationale =
      "Go Lambda candidates did not satisfy pre-registered performance/cost thresholds; retain the Node.js/MongoDB monolith as sole runtime.";
  } else if (!costModel.allWithinCeiling) {
    decision = "reject_keep_node_monolith";
    rationale =
      "One or more AWS cost scenarios exceeded the approved monthly ceiling; retain the Node.js/MongoDB monolith.";
  } else if (!ephemeralAws.liveAwsSandboxVerified) {
    decision = "conditional_hold_pending_aws_sandbox";
    rationale =
      "All local Gate G0 evidence, Arm64/x86 binary benchmarks, cost models, DDD ownership, and rollback fencing checks pass; hold separate repository creation until the AWS sandbox account and OIDC trust checks are executed.";
  } else {
    decision = "approve_pilot_repo_creation";
    rationale =
      "All Gate G0 evidence and live AWS sandbox checks pass; approve creation of the read-only pilot repository while keeping Node.js/MongoDB as the sole business authority.";
  }

  const unsignedResult = {
    soleAuthority: "node-mongodb" as const,
    decision,
    rationale,
    capabilityDisposition,
    workloadBaseline,
    computeComparison,
    costModel,
    dddOwnership,
    ephemeralAws,
    restoreRollback,
  };

  const evidenceDigestSha256 = crypto
    .createHash("sha256")
    .update(JSON.stringify(unsignedResult))
    .digest("hex");

  return {
    ...unsignedResult,
    evidenceDigestSha256,
  };
}

export function executeReadOnlyEpdkPilot(
  query: ReadOnlyEpdkPilotQuery,
  dataset: readonly ReadOnlyEpdkPilotStation[],
  options: ReadOnlyEpdkPilotOptions = {},
): ReadOnlyEpdkPilotResponse {
  const violations: string[] = [];
  if (!/^\d{2}$/.test(query.cityCode)) {
    violations.push(`invalid_city_code:${query.cityCode}`);
  }
  if (!Number.isInteger(query.limit) || query.limit <= 0 || query.limit > PILOT_MAX_PAGE_LIMIT) {
    violations.push(`invalid_pilot_limit:${query.limit}`);
  }
  if (violations.length > 0) {
    throw new GateG0ValidationError(violations);
  }

  if (options.simulatedUpstreamStatus === 403) {
    return {
      status: "upstream_blocked_403",
      authorityMode: "non_authoritative_shadow_read",
      wafBypassAttempted: false,
      stations: [],
      totalMatched: 0,
    };
  }

  const matched = dataset.filter((station) => {
    if (station.cityCode !== query.cityCode) return false;
    if (
      query.operatorName &&
      station.operatorName.toLowerCase() !== query.operatorName.toLowerCase()
    ) {
      return false;
    }
    return true;
  });

  return {
    status: "ok",
    authorityMode: "non_authoritative_shadow_read",
    wafBypassAttempted: false,
    stations: matched.slice(0, query.limit),
    totalMatched: matched.length,
  };
}
