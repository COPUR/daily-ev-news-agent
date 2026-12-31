import crypto from "node:crypto";
import {
  mongoDistributionPolicy,
  type MongoShardCandidate,
  type MongoShardKeyDirection,
} from "./distributionPolicy.js";

export class ShardingReassessmentError extends Error {
  readonly code: string;
  readonly details: readonly string[];

  constructor(code: string, message: string, details: readonly string[] = []) {
    super(message);
    this.name = "ShardingReassessmentError";
    this.code = code;
    this.details = details;
  }
}

export type ShardingReassessmentConfig = {
  storageUtilizationThresholdPct: number;
  storageSustainedDays: number;
  sloBreachSustainedDays: number;
  maxQuerySamplesPerSecond: number;
  minAnalyzeSamples: number;
  minShardKeyCardinality: number;
  maxShardKeyFrequencyShare: number;
  minTargetedReadPct: number;
  minTargetedWritePct: number;
  maxCrossShardTransactionSharePct: number;
  maxTransactionCommitTimeMs: number;
  maxBalancerPauseLagSeconds: number;
};

export const DEFAULT_SHARDING_REASSESSMENT_CONFIG: ShardingReassessmentConfig = {
  storageUtilizationThresholdPct: 70,
  storageSustainedDays: 14,
  sloBreachSustainedDays: 7,
  maxQuerySamplesPerSecond: 10,
  minAnalyzeSamples: 1000,
  minShardKeyCardinality: 100,
  maxShardKeyFrequencyShare: 0.15,
  minTargetedReadPct: 80,
  minTargetedWritePct: 80,
  maxCrossShardTransactionSharePct: 10,
  maxTransactionCommitTimeMs: 15_000,
  maxBalancerPauseLagSeconds: 30,
};

export type ActivationGateEvidence = {
  storageUtilizationPct: number;
  storageSustainedDays: number;
  retentionArchivalApplied: boolean;
  readSloBreachSustainedDays: number;
  indexTuningAndVerticalScalingApplied: boolean;
  wiredTigerCacheEvictionPressure: boolean;
  writeSloBreachSustainedDays: number;
  batchingRetentionVerticalScalingApplied: boolean;
  writeLoadTestReproduced: boolean;
};

export type QuerySamplingEvidence = {
  samplesPerSecond: number;
  windowHours: number;
  teardownCommandPrepared: boolean;
};

export type AnalyzeShardKeyEvidence = {
  sampleSize: number;
  cardinality: number;
  maxFrequencyShare: number;
  monotonicity: "not monotonic" | "monotonic" | "unknown";
  targetedReadPct: number;
  targetedWritePct: number;
};

export type UniqueIndexSpec = {
  name: string;
  key: Record<string, MongoShardKeyDirection>;
  unique: boolean;
};

export type UniqueIndexMitigationStrategy =
  | "compound-prefix-migration"
  | "proxy-unique-collection"
  | "application-idempotency-guard";

export type UniqueIndexMitigation = {
  indexName: string;
  strategy: UniqueIndexMitigationStrategy;
  verified: boolean;
  notes: string;
};

export type CrossShardTransactionPolicyInput = {
  collection?: string;
  readConcern: string;
  writeConcern: string;
  journal: boolean;
  maxCommitTimeMs: number;
  crossShardSharePct: number;
  coLocationStrategy: string;
  partitionedClaimStrategy?: string;
};

export type BalancerPolicyInput = {
  activeWindowStartUtc: string;
  activeWindowStopUtc: string;
  chunkSizeMb: number;
  autoSplitEnabled: boolean;
  maxReplicationLagSecondsBeforePause: number;
  drainingRunbookRef: string;
};

export type FailbackMethod =
  | "unshardCollection"
  | "reshardCollection"
  | "isolated-snapshot-restore";

export type FailbackPlanInput = {
  method: FailbackMethod;
  backupChecksumVerified: boolean;
  reconciliationRequired: boolean;
  rpoSeconds: number;
  rtoMinutes: number;
  abortTriggers: readonly string[];
};

export type AdrApprover = {
  role: string;
  verdict: "APPROVE" | "REQUEST_CHANGES" | "REJECT";
};

export type AdrApprovalRecord = {
  adrId: string;
  headSha: string;
  approvedAt: string;
  approvers: readonly AdrApprover[];
};

export type ShardingReassessmentRequest = {
  database: string;
  collection: string;
  activationGates: ActivationGateEvidence;
  querySampling: QuerySamplingEvidence;
  analyzeShardKey: AnalyzeShardKeyEvidence;
  existingUniqueIndexes: readonly UniqueIndexSpec[];
  uniquenessMitigations: readonly UniqueIndexMitigation[];
  transactions: CrossShardTransactionPolicyInput;
  balancer: BalancerPolicyInput;
  failback: FailbackPlanInput;
  adrApproval?: AdrApprovalRecord;
};

export type GateEvaluationResult = {
  id: string;
  met: boolean;
  reasons: string[];
};

export type PillarCheckResult = {
  passed: boolean;
  violations: string[];
};

export type UniquenessEvaluationResult = PillarCheckResult & {
  incompatibleUniqueIndexes: string[];
  unmitigatedUniqueIndexes: string[];
};

export type ConfigureQueryAnalyzerCommand =
  | {
      configureQueryAnalyzer: string;
      mode: "full";
      samplesPerSecond: number;
    }
  | {
      configureQueryAnalyzer: string;
      mode: "off";
    };

export type AnalyzeShardKeyCommand = {
  analyzeShardKey: string;
  key: Record<string, MongoShardKeyDirection>;
  keyCharacteristics: boolean;
  readWriteDistribution: boolean;
};

export type ShardingReassessmentStatus =
  | "deferred"
  | "ready-for-human-approval"
  | "approved-for-activation";

export type ShardingReassessmentDecision = {
  policyVersion: string;
  database: string;
  collection: string;
  proposedKey: Record<string, MongoShardKeyDirection>;
  status: ShardingReassessmentStatus;
  activationAllowed: boolean;
  deploymentTarget: "replica-set" | "sharded-cluster";
  decisionDigest: string;
  commands: {
    configureQueryAnalyzerStart: ConfigureQueryAnalyzerCommand;
    configureQueryAnalyzerStop: ConfigureQueryAnalyzerCommand;
    analyzeShardKey: AnalyzeShardKeyCommand;
  };
  gates: {
    allMet: boolean;
    unmetGateIds: string[];
    results: GateEvaluationResult[];
  };
  pillars: {
    querySampling: PillarCheckResult;
    analyzeShardKey: PillarCheckResult;
    uniqueness: UniquenessEvaluationResult;
    transactions: PillarCheckResult;
    balancer: PillarCheckResult;
    failback: PillarCheckResult;
  };
  blockingFindings: string[];
};

const VALID_DB_NAME_PATTERN = /^[A-Za-z0-9_-]{1,63}$/;
const VALID_UTC_HHMM_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const VALID_HEAD_SHA_PATTERN = /^[a-f0-9]{40}$/i;
const ALLOWED_HUMAN_APPROVER_ROLES = new Set([
  "owner",
  "business-architect",
  "data-architect",
  "application-architect",
  "technology-architect",
  "security-architect",
  "cicd-devsecops",
]);
const FORBIDDEN_AUTOMATED_ROLE_PATTERN = /(?:agent|bot|automation|auto|self|ai|llm|script)/i;
const VALID_MITIGATION_STRATEGIES = new Set<UniqueIndexMitigationStrategy>([
  "compound-prefix-migration",
  "proxy-unique-collection",
  "application-idempotency-guard",
]);
const VALID_FAILBACK_METHODS = new Set<FailbackMethod>([
  "unshardCollection",
  "reshardCollection",
  "isolated-snapshot-restore",
]);

function parseBoundedNumber(
  source: Record<string, string | undefined>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = source[key];
  if (raw === undefined || String(raw).trim() === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new ShardingReassessmentError(
      "invalid_config",
      `${key} must be a finite number between ${min} and ${max}`,
    );
  }
  return value;
}

export function loadShardingReassessmentConfig(
  source: Record<string, string | undefined> = process.env,
): ShardingReassessmentConfig {
  return {
    ...DEFAULT_SHARDING_REASSESSMENT_CONFIG,
    storageUtilizationThresholdPct: parseBoundedNumber(
      source,
      "MONGODB_SHARDING_GATE_STORAGE_PCT",
      DEFAULT_SHARDING_REASSESSMENT_CONFIG.storageUtilizationThresholdPct,
      1,
      99,
    ),
    storageSustainedDays: parseBoundedNumber(
      source,
      "MONGODB_SHARDING_GATE_STORAGE_DAYS",
      DEFAULT_SHARDING_REASSESSMENT_CONFIG.storageSustainedDays,
      1,
      365,
    ),
    sloBreachSustainedDays: parseBoundedNumber(
      source,
      "MONGODB_SHARDING_GATE_SLO_DAYS",
      DEFAULT_SHARDING_REASSESSMENT_CONFIG.sloBreachSustainedDays,
      1,
      365,
    ),
    maxQuerySamplesPerSecond: parseBoundedNumber(
      source,
      "MONGODB_SHARDING_QUERY_SAMPLING_MAX_PER_SEC",
      DEFAULT_SHARDING_REASSESSMENT_CONFIG.maxQuerySamplesPerSecond,
      1,
      100,
    ),
    minAnalyzeSamples: parseBoundedNumber(
      source,
      "MONGODB_SHARDING_MIN_ANALYZE_SAMPLES",
      DEFAULT_SHARDING_REASSESSMENT_CONFIG.minAnalyzeSamples,
      100,
      1_000_000,
    ),
  };
}

function assertValidDatabaseName(database: string): string {
  const normalized = String(database || "").trim();
  if (!VALID_DB_NAME_PATTERN.test(normalized)) {
    throw new ShardingReassessmentError(
      "invalid_database_name",
      `Invalid MongoDB database name: "${database}"`,
    );
  }
  return normalized;
}

function requireDeferredCandidate(collection: string): MongoShardCandidate {
  const normalized = String(collection || "").trim();
  const candidate = mongoDistributionPolicy.candidates.find(
    (entry) => entry.collection === normalized,
  );
  if (!candidate) {
    throw new ShardingReassessmentError(
      "collection_not_deferred_candidate",
      `Collection "${normalized || "(empty)"}" is not classified as a deferred-candidate collection in mongoDistributionPolicy.`,
    );
  }
  return candidate;
}

function assertFiniteMetric(name: string, value: number, min: number, max: number): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new ShardingReassessmentError(
      "invalid_metric",
      `Metric "${name}" must be a finite number in [${min}, ${max}] (received ${String(value)}).`,
    );
  }
}

function hasShardKeyPrefix(
  indexKey: Record<string, MongoShardKeyDirection>,
  proposedKey: ReadonlyArray<readonly [string, MongoShardKeyDirection]>,
): boolean {
  const entries = Object.entries(indexKey);
  return proposedKey.every(([field, direction], offset) => {
    const actual = entries[offset];
    return actual?.[0] === field && actual[1] === direction;
  });
}

export function buildConfigureQueryAnalyzerCommand(
  input: {
    database: string;
    collection: string;
    mode: "full" | "off";
    samplesPerSecond?: number;
  },
  config: ShardingReassessmentConfig = DEFAULT_SHARDING_REASSESSMENT_CONFIG,
): ConfigureQueryAnalyzerCommand {
  const database = assertValidDatabaseName(input.database);
  const candidate = requireDeferredCandidate(input.collection);
  const namespace = `${database}.${candidate.collection}`;

  if (input.mode === "off") {
    return {
      configureQueryAnalyzer: namespace,
      mode: "off",
    };
  }

  if (input.mode !== "full") {
    throw new ShardingReassessmentError(
      "invalid_query_analyzer_mode",
      `Unsupported configureQueryAnalyzer mode: "${String(input.mode)}"`,
    );
  }

  const samplesPerSecond = input.samplesPerSecond;
  if (
    typeof samplesPerSecond !== "number"
    || !Number.isFinite(samplesPerSecond)
    || samplesPerSecond <= 0
    || samplesPerSecond > config.maxQuerySamplesPerSecond
  ) {
    throw new ShardingReassessmentError(
      "invalid_query_sampling_rate",
      `samplesPerSecond must be in (0, ${config.maxQuerySamplesPerSecond}] to protect primary workload.`,
    );
  }

  return {
    configureQueryAnalyzer: namespace,
    mode: "full",
    samplesPerSecond,
  };
}

export function buildAnalyzeShardKeyCommand(input: {
  database: string;
  collection: string;
  keyCharacteristics?: boolean;
  readWriteDistribution?: boolean;
}): AnalyzeShardKeyCommand {
  const database = assertValidDatabaseName(input.database);
  const candidate = requireDeferredCandidate(input.collection);
  return {
    analyzeShardKey: `${database}.${candidate.collection}`,
    key: Object.fromEntries(candidate.proposedKey) as Record<string, MongoShardKeyDirection>,
    keyCharacteristics: input.keyCharacteristics ?? true,
    readWriteDistribution: input.readWriteDistribution ?? true,
  };
}

export function evaluateAnalyzeShardKeyReport(
  evidence: AnalyzeShardKeyEvidence,
  config: ShardingReassessmentConfig = DEFAULT_SHARDING_REASSESSMENT_CONFIG,
): PillarCheckResult {
  assertFiniteMetric("analyzeShardKey.sampleSize", evidence.sampleSize, 0, Number.MAX_SAFE_INTEGER);
  assertFiniteMetric("analyzeShardKey.cardinality", evidence.cardinality, 0, Number.MAX_SAFE_INTEGER);
  assertFiniteMetric("analyzeShardKey.maxFrequencyShare", evidence.maxFrequencyShare, 0, 1);
  assertFiniteMetric("analyzeShardKey.targetedReadPct", evidence.targetedReadPct, 0, 100);
  assertFiniteMetric("analyzeShardKey.targetedWritePct", evidence.targetedWritePct, 0, 100);

  const violations: string[] = [];
  if (evidence.sampleSize < config.minAnalyzeSamples) {
    violations.push(
      `analyzeShardKey sampleSize ${evidence.sampleSize} is below minimum ${config.minAnalyzeSamples}`,
    );
  }
  if (evidence.cardinality < config.minShardKeyCardinality) {
    violations.push(
      `shard-key cardinality ${evidence.cardinality} is below minimum ${config.minShardKeyCardinality}`,
    );
  }
  if (evidence.maxFrequencyShare > config.maxShardKeyFrequencyShare) {
    violations.push(
      `shard-key maxFrequencyShare ${evidence.maxFrequencyShare} exceeds limit ${config.maxShardKeyFrequencyShare}`,
    );
  }
  if (evidence.monotonicity !== "not monotonic") {
    violations.push(
      `shard-key monotonicity "${evidence.monotonicity}" risks hot-shard append skew`,
    );
  }
  if (evidence.targetedReadPct < config.minTargetedReadPct) {
    violations.push(
      `targetedReadPct ${evidence.targetedReadPct}% is below minimum ${config.minTargetedReadPct}%`,
    );
  }
  if (evidence.targetedWritePct < config.minTargetedWritePct) {
    violations.push(
      `targetedWritePct ${evidence.targetedWritePct}% is below minimum ${config.minTargetedWritePct}%`,
    );
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}

export function evaluateShardingActivationGates(
  evidence: ActivationGateEvidence,
  analyzeShardKey: AnalyzeShardKeyEvidence,
  config: ShardingReassessmentConfig = DEFAULT_SHARDING_REASSESSMENT_CONFIG,
): { allMet: boolean; unmetGateIds: string[]; results: GateEvaluationResult[] } {
  assertFiniteMetric("activationGates.storageUtilizationPct", evidence.storageUtilizationPct, 0, 100);
  assertFiniteMetric("activationGates.storageSustainedDays", evidence.storageSustainedDays, 0, 3650);
  assertFiniteMetric("activationGates.readSloBreachSustainedDays", evidence.readSloBreachSustainedDays, 0, 3650);
  assertFiniteMetric("activationGates.writeSloBreachSustainedDays", evidence.writeSloBreachSustainedDays, 0, 3650);

  const capacityReasons: string[] = [];
  if (!evidence.retentionArchivalApplied) {
    capacityReasons.push("retention and archival policies (REL-005) have not been applied first");
  }
  if (evidence.storageUtilizationPct < config.storageUtilizationThresholdPct) {
    capacityReasons.push(
      `storage utilization ${evidence.storageUtilizationPct}% is below threshold ${config.storageUtilizationThresholdPct}%`,
    );
  }
  if (evidence.storageSustainedDays < config.storageSustainedDays) {
    capacityReasons.push(
      `storage utilization sustained for ${evidence.storageSustainedDays}d (requires >= ${config.storageSustainedDays}d)`,
    );
  }

  const workingSetReasons: string[] = [];
  if (!evidence.indexTuningAndVerticalScalingApplied) {
    workingSetReasons.push("index/query tuning and vertical scaling must be exhausted first");
  }
  if (!evidence.wiredTigerCacheEvictionPressure) {
    workingSetReasons.push("WiredTiger cache eviction pressure has not been observed");
  }
  if (evidence.readSloBreachSustainedDays < config.sloBreachSustainedDays) {
    workingSetReasons.push(
      `read SLO breach sustained for ${evidence.readSloBreachSustainedDays}d (requires >= ${config.sloBreachSustainedDays}d)`,
    );
  }

  const writeReasons: string[] = [];
  if (!evidence.batchingRetentionVerticalScalingApplied) {
    writeReasons.push("batching, retention, and vertical scaling must be exhausted first");
  }
  if (!evidence.writeLoadTestReproduced) {
    writeReasons.push("production-like load-test reproduction of write saturation is missing");
  }
  if (evidence.writeSloBreachSustainedDays < config.sloBreachSustainedDays) {
    writeReasons.push(
      `write SLO breach sustained for ${evidence.writeSloBreachSustainedDays}d (requires >= ${config.sloBreachSustainedDays}d)`,
    );
  }

  const shardKeyQuality = evaluateAnalyzeShardKeyReport(analyzeShardKey, config);

  const results: GateEvaluationResult[] = [
    { id: "single-shard-capacity", met: capacityReasons.length === 0, reasons: capacityReasons },
    { id: "working-set-pressure", met: workingSetReasons.length === 0, reasons: workingSetReasons },
    { id: "write-throughput", met: writeReasons.length === 0, reasons: writeReasons },
    { id: "shard-key-quality", met: shardKeyQuality.passed, reasons: shardKeyQuality.violations },
  ];
  const unmetGateIds = results.filter((gate) => !gate.met).map((gate) => gate.id);

  return {
    allMet: unmetGateIds.length === 0,
    unmetGateIds,
    results,
  };
}

export function evaluateUniquenessStrategy(input: {
  collection: string;
  existingUniqueIndexes: readonly UniqueIndexSpec[];
  mitigations: readonly UniqueIndexMitigation[];
}): UniquenessEvaluationResult {
  const candidate = requireDeferredCandidate(input.collection);
  const mitigationByIndex = new Map<string, UniqueIndexMitigation>();
  for (const mitigation of input.mitigations) {
    if (!VALID_MITIGATION_STRATEGIES.has(mitigation.strategy)) {
      throw new ShardingReassessmentError(
        "invalid_uniqueness_mitigation",
        `Unsupported uniqueness mitigation strategy "${String(mitigation.strategy)}" for index "${mitigation.indexName}"`,
      );
    }
    mitigationByIndex.set(mitigation.indexName, mitigation);
  }

  const incompatibleUniqueIndexes: string[] = [];
  const unmitigatedUniqueIndexes: string[] = [];
  const violations: string[] = [];

  for (const index of input.existingUniqueIndexes) {
    if (!index.unique || index.name === "_id_") continue;
    if (hasShardKeyPrefix(index.key, candidate.proposedKey)) continue;

    incompatibleUniqueIndexes.push(index.name);
    const mitigation = mitigationByIndex.get(index.name);
    if (!mitigation || !mitigation.verified || !String(mitigation.notes || "").trim()) {
      unmitigatedUniqueIndexes.push(index.name);
      violations.push(
        `unique index "${index.name}" lacks proposed shard-key prefix and has no verified mitigation`,
      );
    }
  }

  return {
    passed: violations.length === 0,
    violations,
    incompatibleUniqueIndexes,
    unmitigatedUniqueIndexes,
  };
}

export function evaluateCrossShardTransactionPolicy(
  input: CrossShardTransactionPolicyInput,
  config: ShardingReassessmentConfig = DEFAULT_SHARDING_REASSESSMENT_CONFIG,
): PillarCheckResult {
  assertFiniteMetric("transactions.maxCommitTimeMs", input.maxCommitTimeMs, 1, 600_000);
  assertFiniteMetric("transactions.crossShardSharePct", input.crossShardSharePct, 0, 100);

  const violations: string[] = [];
  if (input.readConcern !== "snapshot") {
    violations.push(`readConcern must be "snapshot" (received "${input.readConcern}")`);
  }
  if (input.writeConcern !== "majority") {
    violations.push(`writeConcern must be "majority" (received "${input.writeConcern}")`);
  }
  if (!input.journal) {
    violations.push("journaled writes (j: true) are mandatory for sharded transactions");
  }
  if (input.maxCommitTimeMs > config.maxTransactionCommitTimeMs) {
    violations.push(
      `maxCommitTimeMs ${input.maxCommitTimeMs} exceeds policy ceiling ${config.maxTransactionCommitTimeMs}`,
    );
  }
  if (input.crossShardSharePct > config.maxCrossShardTransactionSharePct) {
    violations.push(
      `crossShardSharePct ${input.crossShardSharePct}% exceeds budget ${config.maxCrossShardTransactionSharePct}%`,
    );
  }
  if (!String(input.coLocationStrategy || "").trim()) {
    violations.push("coLocationStrategy is required for multi-document transactions");
  }
  if (
    (input.collection === "event_outbox" || input.collection === "catalog_outbox_events")
    && !String(input.partitionedClaimStrategy || "").trim()
  ) {
    violations.push(
      `${input.collection} requires an explicit partitionedClaimStrategy so due-event polling does not scatter-gather`,
    );
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}

export function evaluateBalancerPolicy(
  input: BalancerPolicyInput,
  config: ShardingReassessmentConfig = DEFAULT_SHARDING_REASSESSMENT_CONFIG,
): PillarCheckResult {
  assertFiniteMetric("balancer.chunkSizeMb", input.chunkSizeMb, 1, 16_384);
  assertFiniteMetric(
    "balancer.maxReplicationLagSecondsBeforePause",
    input.maxReplicationLagSecondsBeforePause,
    1,
    3600,
  );

  const violations: string[] = [];
  if (!VALID_UTC_HHMM_PATTERN.test(input.activeWindowStartUtc)) {
    violations.push(`invalid activeWindowStartUtc "${input.activeWindowStartUtc}" (expected HH:MM)`);
  }
  if (!VALID_UTC_HHMM_PATTERN.test(input.activeWindowStopUtc)) {
    violations.push(`invalid activeWindowStopUtc "${input.activeWindowStopUtc}" (expected HH:MM)`);
  }
  if (input.activeWindowStartUtc === input.activeWindowStopUtc) {
    violations.push("balancer activeWindowStartUtc and activeWindowStopUtc must define a bounded window");
  }
  if (input.chunkSizeMb < 32 || input.chunkSizeMb > 1024) {
    violations.push(`balancer chunkSizeMb ${input.chunkSizeMb} must be within [32, 1024] MiB`);
  }
  if (input.maxReplicationLagSecondsBeforePause > config.maxBalancerPauseLagSeconds) {
    violations.push(
      `maxReplicationLagSecondsBeforePause ${input.maxReplicationLagSecondsBeforePause}s exceeds REL-004 lag ceiling ${config.maxBalancerPauseLagSeconds}s`,
    );
  }
  if (!String(input.drainingRunbookRef || "").trim()) {
    violations.push("drainingRunbookRef is required for shard draining and rebalance operations");
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}

export function evaluateFailbackPlan(input: FailbackPlanInput): PillarCheckResult {
  const violations: string[] = [];
  if (!VALID_FAILBACK_METHODS.has(input.method)) {
    throw new ShardingReassessmentError(
      "invalid_failback_method",
      `Unsupported failback method "${String(input.method)}"`,
    );
  }
  if (!input.backupChecksumVerified) {
    violations.push("verified pre-cutover backup checksum is required before sharding activation");
  }
  if (!input.reconciliationRequired) {
    violations.push("post-failback mongo:reconcile verification must be mandatory");
  }
  if (typeof input.rpoSeconds !== "number" || !Number.isFinite(input.rpoSeconds) || input.rpoSeconds < 0) {
    violations.push("rpoSeconds must be a non-negative finite number");
  }
  if (
    typeof input.rtoMinutes !== "number"
    || !Number.isFinite(input.rtoMinutes)
    || input.rtoMinutes <= 0
    || input.rtoMinutes > 60
  ) {
    violations.push("rtoMinutes must be in (0, 60] minutes");
  }
  const cleanTriggers = input.abortTriggers.map((trigger) => String(trigger || "").trim()).filter(Boolean);
  if (cleanTriggers.length < 2) {
    violations.push("at least two concrete abortTriggers are required for failback execution");
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}

function evaluateQuerySamplingPillar(
  input: QuerySamplingEvidence,
  config: ShardingReassessmentConfig,
): PillarCheckResult {
  assertFiniteMetric("querySampling.windowHours", input.windowHours, 0, 8760);
  if (
    typeof input.samplesPerSecond !== "number"
    || !Number.isFinite(input.samplesPerSecond)
    || input.samplesPerSecond <= 0
    || input.samplesPerSecond > config.maxQuerySamplesPerSecond
  ) {
    throw new ShardingReassessmentError(
      "invalid_query_sampling_rate",
      `querySampling.samplesPerSecond must be in (0, ${config.maxQuerySamplesPerSecond}]`,
    );
  }

  const violations: string[] = [];
  if (input.windowHours < 1) {
    violations.push("query sampling windowHours must be at least 1 hour of representative traffic");
  }
  if (!input.teardownCommandPrepared) {
    violations.push("configureQueryAnalyzer mode=off teardown command must be prepared");
  }
  return {
    passed: violations.length === 0,
    violations,
  };
}

function validateAdrApproval(approval: AdrApprovalRecord): void {
  if (!/^ADR-\d{4}$/.test(String(approval.adrId || "").trim())) {
    throw new ShardingReassessmentError("invalid_adr_approval", "adrApproval.adrId must match ADR-XXXX");
  }
  if (!VALID_HEAD_SHA_PATTERN.test(String(approval.headSha || "").trim())) {
    throw new ShardingReassessmentError("invalid_adr_approval", "adrApproval.headSha must be a 40-char SHA");
  }
  const parsedDate = Date.parse(String(approval.approvedAt || ""));
  if (!Number.isFinite(parsedDate)) {
    throw new ShardingReassessmentError("invalid_adr_approval", "adrApproval.approvedAt must be a valid ISO timestamp");
  }
  if (!Array.isArray(approval.approvers) || approval.approvers.length < 2) {
    throw new ShardingReassessmentError(
      "invalid_adr_approval",
      "adrApproval requires at least two distinct human/architect approvers",
    );
  }
  const seenRoles = new Set<string>();
  for (const approver of approval.approvers) {
    const role = String(approver.role || "").trim().toLowerCase();
    if (FORBIDDEN_AUTOMATED_ROLE_PATTERN.test(role) || !ALLOWED_HUMAN_APPROVER_ROLES.has(role)) {
      throw new ShardingReassessmentError(
        "self_approval_forbidden",
        `Approver role "${approver.role}" is not an authorized human/architect approval role`,
      );
    }
    if (approver.verdict !== "APPROVE") {
      throw new ShardingReassessmentError(
        "adr_not_approved",
        `Approver "${approver.role}" did not record APPROVE verdict`,
      );
    }
    if (seenRoles.has(role)) {
      throw new ShardingReassessmentError(
        "duplicate_approver_role",
        `Approver role "${approver.role}" must be distinct across required sign-offs`,
      );
    }
    seenRoles.add(role);
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalize(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function computeDecisionDigest(payload: unknown): string {
  const canonicalJson = JSON.stringify(canonicalize(payload));
  return crypto.createHash("sha256").update(canonicalJson).digest("hex");
}

export function reassessMongoSharding(
  request: ShardingReassessmentRequest,
  config: ShardingReassessmentConfig = DEFAULT_SHARDING_REASSESSMENT_CONFIG,
): ShardingReassessmentDecision {
  const database = assertValidDatabaseName(request.database);
  const candidate = requireDeferredCandidate(request.collection);

  const querySampling = evaluateQuerySamplingPillar(request.querySampling, config);
  const configureQueryAnalyzerStart = buildConfigureQueryAnalyzerCommand(
    {
      database,
      collection: candidate.collection,
      mode: "full",
      samplesPerSecond: request.querySampling.samplesPerSecond,
    },
    config,
  );
  const configureQueryAnalyzerStop = buildConfigureQueryAnalyzerCommand(
    {
      database,
      collection: candidate.collection,
      mode: "off",
    },
    config,
  );
  const analyzeShardKeyCommand = buildAnalyzeShardKeyCommand({
    database,
    collection: candidate.collection,
  });

  if (request.adrApproval) {
    validateAdrApproval(request.adrApproval);
  }

  const gates = evaluateShardingActivationGates(
    request.activationGates,
    request.analyzeShardKey,
    config,
  );
  const analyzeShardKey = evaluateAnalyzeShardKeyReport(request.analyzeShardKey, config);
  const uniqueness = evaluateUniquenessStrategy({
    collection: candidate.collection,
    existingUniqueIndexes: request.existingUniqueIndexes,
    mitigations: request.uniquenessMitigations,
  });
  const transactions = evaluateCrossShardTransactionPolicy(
    { ...request.transactions, collection: candidate.collection },
    config,
  );
  const balancer = evaluateBalancerPolicy(request.balancer, config);
  const failback = evaluateFailbackPlan(request.failback);

  const blockingFindings: string[] = [
    ...gates.results.flatMap((gate) => gate.reasons.map((reason) => `[gate:${gate.id}] ${reason}`)),
    ...querySampling.violations.map((reason) => `[querySampling] ${reason}`),
    ...uniqueness.violations.map((reason) => `[uniqueness] ${reason}`),
    ...transactions.violations.map((reason) => `[transactions] ${reason}`),
    ...balancer.violations.map((reason) => `[balancer] ${reason}`),
    ...failback.violations.map((reason) => `[failback] ${reason}`),
  ];

  const allPillarsPassed =
    querySampling.passed
    && analyzeShardKey.passed
    && uniqueness.passed
    && transactions.passed
    && balancer.passed
    && failback.passed;

  let status: ShardingReassessmentStatus = "deferred";
  let activationAllowed = false;
  let deploymentTarget: "replica-set" | "sharded-cluster" = "replica-set";

  if (gates.allMet && allPillarsPassed) {
    if (request.adrApproval) {
      status = "approved-for-activation";
      activationAllowed = true;
      deploymentTarget = "sharded-cluster";
    } else {
      status = "ready-for-human-approval";
    }
  }

  const decisionDigest = computeDecisionDigest({
    policyVersion: mongoDistributionPolicy.version,
    database,
    collection: candidate.collection,
    request,
    config,
    status,
  });

  return {
    policyVersion: mongoDistributionPolicy.version,
    database,
    collection: candidate.collection,
    proposedKey: Object.fromEntries(candidate.proposedKey) as Record<string, MongoShardKeyDirection>,
    status,
    activationAllowed,
    deploymentTarget,
    decisionDigest,
    commands: {
      configureQueryAnalyzerStart,
      configureQueryAnalyzerStop,
      analyzeShardKey: analyzeShardKeyCommand,
    },
    gates,
    pillars: {
      querySampling,
      analyzeShardKey,
      uniqueness,
      transactions,
      balancer,
      failback,
    },
    blockingFindings,
  };
}

export class InMemoryShardingReassessmentStore {
  private readonly recordsByDigest = new Map<string, ShardingReassessmentDecision>();

  record(
    request: ShardingReassessmentRequest,
    config: ShardingReassessmentConfig = DEFAULT_SHARDING_REASSESSMENT_CONFIG,
  ): { decision: ShardingReassessmentDecision; deduplicated: boolean; recordCount: number } {
    const decision = reassessMongoSharding(request, config);
    const existing = this.recordsByDigest.get(decision.decisionDigest);
    if (existing) {
      return {
        decision: existing,
        deduplicated: true,
        recordCount: this.recordsByDigest.size,
      };
    }
    this.recordsByDigest.set(decision.decisionDigest, decision);
    return {
      decision,
      deduplicated: false,
      recordCount: this.recordsByDigest.size,
    };
  }

  list(): readonly ShardingReassessmentDecision[] {
    return [...this.recordsByDigest.values()];
  }
}
