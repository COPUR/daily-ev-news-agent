export type CapabilityDispositionStatus =
  | "port"
  | "edge-alias"
  | "retain"
  | "companion"
  | "defer"
  | "retire";

export type ComputeCandidateId =
  | "node-monolith"
  | "go-lambda-arm64"
  | "go-lambda-amd64"
  | "go-ecs-fargate";

export type GateG0DecisionOutcome =
  | "approve_pilot_repo_creation"
  | "conditional_hold_pending_aws_sandbox"
  | "reject_keep_node_monolith";

export interface CapabilityDispositionEntry {
  readonly capabilityId: string;
  readonly category: string;
  readonly disposition: CapabilityDispositionStatus;
  readonly targetOwner: string;
  readonly rationale: string;
}

export interface CapabilityDispositionReport {
  readonly totalRequired: number;
  readonly totalDispositioned: number;
  readonly coveragePct: number;
  readonly omittedCapabilities: readonly string[];
  readonly countsByDisposition: Record<CapabilityDispositionStatus, number>;
}

export interface WorkloadBaseline {
  readonly manifestSha256: string;
  readonly samplingWindowDays: number;
  readonly synchronous: {
    readonly requestsPerMonth: number;
    readonly peakRps: number;
    readonly p95PayloadKb: number;
    readonly latencySloMs: number;
  };
  readonly acquisition: {
    readonly sourcesPerRun: number;
    readonly runsPerDay: number;
    readonly p95ResponseKb: number;
  };
  readonly content: {
    readonly articlesPerDay: number;
    readonly p95BodyKb: number;
    readonly duplicateRatePct: number;
  };
  readonly publishing: {
    readonly commandsPerDay: number;
    readonly approvalExpiryMinutes: number;
  };
  readonly cpoPricing: {
    readonly operators: number;
    readonly stationsPerSnapshot: number;
    readonly updatesPerDay: number;
  };
  readonly ai: {
    readonly callsPerArticle: number;
    readonly p95InputTokens: number;
    readonly p95OutputTokens: number;
    readonly monthlyBudgetUsd: number;
  };
  readonly recovery: {
    readonly targetRpoMinutes: number;
    readonly targetRtoMinutes: number;
    readonly replayWindowHours: number;
    readonly auditRetentionDays: number;
  };
}

export interface WorkloadBaselineReport {
  readonly valid: boolean;
  readonly manifestSha256: string;
  readonly samplingWindowDays: number;
  readonly estimatedMonthlyArticles: number;
  readonly estimatedMonthlyAiCalls: number;
}

export interface ComputeBenchmarkThresholds {
  readonly maxP95LatencyMs: number;
  readonly maxP99LatencyMs: number;
  readonly maxColdStartTailMs: number;
  readonly maxErrorRatePct: number;
  readonly maxZipSizeMb: number;
  readonly maxMonthlyCostUsd: number;
  readonly maxRtoMinutes: number;
}

export interface ComputeBenchmarkCandidate {
  readonly id: ComputeCandidateId;
  readonly runtime: string;
  readonly architecture: "arm64" | "amd64";
  readonly p95LatencyMs: number;
  readonly p99LatencyMs: number;
  readonly coldStartTailMs: number;
  readonly errorRatePct: number;
  readonly rawBinarySizeMb: number;
  readonly zipSizeMb: number;
  readonly cgoEnabled: boolean;
  readonly handlerBinaryName: string;
  readonly estimatedMonthlyCostUsd: number;
  readonly rtoMinutes: number;
  readonly operationalBurdenScore: number;
}

export interface ComputeCandidateEvaluation {
  readonly id: ComputeCandidateId;
  readonly passedAllThresholds: boolean;
  readonly failedThresholds: readonly string[];
  readonly p95LatencyMs: number;
  readonly p99LatencyMs: number;
  readonly estimatedMonthlyCostUsd: number;
}

export interface ComputeComparisonReport {
  readonly thresholds: ComputeBenchmarkThresholds;
  readonly candidates: readonly ComputeCandidateEvaluation[];
  readonly recommendedCandidate: ComputeCandidateId;
  readonly armVsX86SpeedupPct: number;
  readonly armVsX86ZipReductionPct: number;
}

export interface LeanHttpDemoInput {
  readonly requests: number;
  readonly memoryGb: number;
  readonly durationSeconds: number;
  readonly lambdaRequestRatePerMillionUsd: number;
  readonly lambdaArmGbSecondRateUsd: number;
  readonly httpApiRatePerMillionUsd: number;
}

export interface LeanHttpDemoResult {
  readonly gbSeconds: number;
  readonly lambdaDurationUsd: number;
  readonly lambdaRequestsUsd: number;
  readonly lambdaSubtotalUsd: number;
  readonly httpApiUsd: number;
  readonly leanHttpDemoSubtotalUsd: number;
}

export interface CostPricingRates {
  readonly lambdaRequestPerMillionUsd: number;
  readonly lambdaArmGbSecondUsd: number;
  readonly restApiPerMillionUsd: number;
  readonly wafWebAclMonthlyUsd: number;
  readonly wafRuleMonthlyUsd: number;
  readonly wafRequestsPerMillionUsd: number;
  readonly dynamoReadPerMillionUsd: number;
  readonly dynamoWritePerMillionUsd: number;
  readonly dynamoStoragePerGbUsd: number;
  readonly s3StoragePerGbUsd: number;
  readonly sqsEventBridgePerMillionUsd: number;
  readonly stepFunctionsPerThousandTransitionsUsd: number;
  readonly cloudWatchLogIngestPerGbUsd: number;
  readonly kmsSecretsMonthlyFixedUsd: number;
  readonly backupPerGbUsd: number;
  readonly natGatewayMonthlyFixedUsd: number;
}

export interface CostScenarioInput {
  readonly scenarioId:
    | "dev-base"
    | "stage-base"
    | "prod-low"
    | "prod-expected"
    | "prod-peak-replay";
  readonly apiRequests: number;
  readonly lambdaAvgMemoryGb: number;
  readonly lambdaAvgDurationSec: number;
  readonly asyncMessages: number;
  readonly dynamoReadUnitsMillions: number;
  readonly dynamoWriteUnitsMillions: number;
  readonly dynamoStorageGb: number;
  readonly s3AndLogGb: number;
  readonly stepFunctionTransitionsThousands: number;
  readonly modelMonthlyCostUsd: number;
  readonly wafRuleCount: number;
  readonly includeNatGateway: boolean;
  readonly monthlyCeilingUsd: number;
}

export interface CostScenarioBreakdown {
  readonly scenarioId: CostScenarioInput["scenarioId"];
  readonly lambdaUsd: number;
  readonly apiAndWafUsd: number;
  readonly dataAndStorageUsd: number;
  readonly messagingAndWorkflowUsd: number;
  readonly observabilityAndSecurityUsd: number;
  readonly modelUsd: number;
  readonly fixedOverheadUsd: number;
  readonly totalMonthlyUsd: number;
  readonly monthlyCeilingUsd: number;
  readonly withinCeiling: boolean;
}

export interface CostModelWorksheet {
  readonly region: string;
  readonly pricingDate: string;
  readonly freeTierExcludedFromBaseline: true;
  readonly leanHttpDemoSubtotalUsd: number;
  readonly scenarios: readonly CostScenarioBreakdown[];
  readonly allWithinCeiling: boolean;
}

export interface DddOwnershipEntry {
  readonly context: string;
  readonly soleAuthority: "node-mongodb" | "non-authoritative-shadow";
  readonly activeWriters: readonly string[];
  readonly shadowOnly: boolean;
  readonly aggregates: readonly string[];
  readonly targetAwsStore: string;
}

export interface DddOwnershipReport {
  readonly totalContexts: number;
  readonly dualWriterCount: number;
  readonly soleBusinessAuthority: "node-mongodb";
  readonly firstReadPilotContext: string;
  readonly firstAuthorityCandidateContext: string;
}

export interface EphemeralAwsReadinessCheck {
  readonly checkId: string;
  readonly scope: "local_contract" | "live_aws_sandbox";
  readonly description: string;
  readonly passed: boolean;
  readonly evidenceRef: string;
}

export interface EphemeralAwsTestReport {
  readonly localContractChecksPassed: boolean;
  readonly liveAwsSandboxVerified: boolean;
  readonly passedCount: number;
  readonly totalCount: number;
  readonly pendingLiveChecks: readonly string[];
}

export interface RestoreRollbackDrillInput {
  readonly context: string;
  readonly sourceRecordCount: number;
  readonly restoredRecordCount: number;
  readonly sourceHashSha256: string;
  readonly restoredHashSha256: string;
  readonly reverseDeltaReconciled: boolean;
  readonly writerFencingProven: boolean;
  readonly measuredRtoMinutes: number;
  readonly targetRtoMinutes: number;
}

export interface RestoreRollbackEvidence {
  readonly context: string;
  readonly passed: boolean;
  readonly countMatched: boolean;
  readonly hashMatched: boolean;
  readonly reverseDeltaReconciled: boolean;
  readonly writerFencingProven: boolean;
  readonly withinRto: boolean;
}

export interface GateG0EvaluationInput {
  readonly requiredCapabilityIds: readonly string[];
  readonly capabilityEntries: readonly CapabilityDispositionEntry[];
  readonly workloadBaseline: WorkloadBaseline;
  readonly computeThresholds: ComputeBenchmarkThresholds;
  readonly computeCandidates: readonly ComputeBenchmarkCandidate[];
  readonly costRegion: string;
  readonly costPricingDate: string;
  readonly costRates: CostPricingRates;
  readonly costScenarios: readonly CostScenarioInput[];
  readonly dddOwnership: readonly DddOwnershipEntry[];
  readonly ephemeralAwsChecks: readonly EphemeralAwsReadinessCheck[];
  readonly restoreRollback: RestoreRollbackDrillInput;
}

export interface GateG0EvaluationResult {
  readonly soleAuthority: "node-mongodb";
  readonly decision: GateG0DecisionOutcome;
  readonly rationale: string;
  readonly capabilityDisposition: CapabilityDispositionReport;
  readonly workloadBaseline: WorkloadBaselineReport;
  readonly computeComparison: ComputeComparisonReport;
  readonly costModel: CostModelWorksheet;
  readonly dddOwnership: DddOwnershipReport;
  readonly ephemeralAws: EphemeralAwsTestReport;
  readonly restoreRollback: RestoreRollbackEvidence;
  readonly evidenceDigestSha256: string;
}

export interface ReadOnlyEpdkPilotStation {
  readonly stationId: string;
  readonly cityCode: string;
  readonly operatorName: string;
  readonly acTariffMinorUnits: number;
  readonly dcTariffMinorUnits: number;
  readonly currency: "TRY";
  readonly observedAtIso: string;
}

export interface ReadOnlyEpdkPilotQuery {
  readonly cityCode: string;
  readonly limit: number;
  readonly operatorName?: string;
}

export interface ReadOnlyEpdkPilotOptions {
  readonly simulatedUpstreamStatus?: 200 | 403;
}

export interface ReadOnlyEpdkPilotResponse {
  readonly status: "ok" | "upstream_blocked_403";
  readonly authorityMode: "non_authoritative_shadow_read";
  readonly wafBypassAttempted: false;
  readonly stations: readonly ReadOnlyEpdkPilotStation[];
  readonly totalMatched: number;
}
