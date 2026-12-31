import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildAnalyzeShardKeyCommand,
  buildConfigureQueryAnalyzerCommand,
  evaluateAnalyzeShardKeyReport,
  evaluateBalancerPolicy,
  evaluateCrossShardTransactionPolicy,
  evaluateFailbackPlan,
  evaluateShardingActivationGates,
  evaluateUniquenessStrategy,
  InMemoryShardingReassessmentStore,
  loadShardingReassessmentConfig,
  reassessMongoSharding,
  ShardingReassessmentError,
  type ShardingReassessmentRequest,
} from "../src/infrastructure/mongodb/shardingReassessment.js";
import { runMongoShardingReassessmentCli } from "../src/scripts/reassessMongoSharding.js";

const REPO_ROOT = path.resolve(process.cwd(), "..");

function makeBaseRequest(collection = "cpo_comparison_lines"): ShardingReassessmentRequest {
  return {
    database: "daily_ev_news_agent",
    collection,
    activationGates: {
      storageUtilizationPct: 76,
      storageSustainedDays: 18,
      retentionArchivalApplied: true,
      readSloBreachSustainedDays: 10,
      indexTuningAndVerticalScalingApplied: true,
      wiredTigerCacheEvictionPressure: true,
      writeSloBreachSustainedDays: 9,
      batchingRetentionVerticalScalingApplied: true,
      writeLoadTestReproduced: true,
    },
    querySampling: {
      samplesPerSecond: 6,
      windowHours: 24,
      teardownCommandPrepared: true,
    },
    analyzeShardKey: {
      sampleSize: 2000,
      cardinality: 800,
      maxFrequencyShare: 0.05,
      monotonicity: "not monotonic",
      targetedReadPct: 91,
      targetedWritePct: 95,
    },
    existingUniqueIndexes: [
      { name: "id_1", key: { id: 1 }, unique: true },
    ],
    uniquenessMitigations: [
      {
        indexName: "id_1",
        strategy: "compound-prefix-migration",
        verified: true,
        notes: "Prefix id unique index with cpoKey before enabling sharding.",
      },
    ],
    transactions: {
      readConcern: "snapshot",
      writeConcern: "majority",
      journal: true,
      maxCommitTimeMs: 12000,
      crossShardSharePct: 4,
      coLocationStrategy: "Co-locate comparison parent and lines on cpoKey.",
    },
    balancer: {
      activeWindowStartUtc: "01:00",
      activeWindowStopUtc: "05:00",
      chunkSizeMb: 128,
      autoSplitEnabled: true,
      maxReplicationLagSecondsBeforePause: 20,
      drainingRunbookRef: "docs/architecture/ADR-0023-MONGODB-SHARDING-REASSESSMENT-AND-ACTIVATION-GATES.md",
    },
    failback: {
      method: "isolated-snapshot-restore",
      backupChecksumVerified: true,
      reconciliationRequired: true,
      rpoSeconds: 0,
      rtoMinutes: 30,
      abortTriggers: [
        "p95 write latency > 250ms for 10 minutes",
        "replication lag > 30s during chunk migration",
      ],
    },
  };
}

describe("PLAT-004 MongoDB sharding reassessment and activation gates", () => {
  it("loads Twelve-Factor sharding gate thresholds from environment variables and rejects invalid bounds", () => {
    const defaults = loadShardingReassessmentConfig({});
    expect(defaults.storageUtilizationThresholdPct).toBe(70);
    expect(defaults.storageSustainedDays).toBe(14);
    expect(defaults.sloBreachSustainedDays).toBe(7);
    expect(defaults.maxQuerySamplesPerSecond).toBe(10);
    expect(defaults.minAnalyzeSamples).toBe(1000);

    const custom = loadShardingReassessmentConfig({
      MONGODB_SHARDING_GATE_STORAGE_PCT: "75",
      MONGODB_SHARDING_GATE_STORAGE_DAYS: "21",
      MONGODB_SHARDING_GATE_SLO_DAYS: "10",
      MONGODB_SHARDING_QUERY_SAMPLING_MAX_PER_SEC: "8",
      MONGODB_SHARDING_MIN_ANALYZE_SAMPLES: "1500",
    });
    expect(custom.storageUtilizationThresholdPct).toBe(75);
    expect(custom.storageSustainedDays).toBe(21);
    expect(custom.sloBreachSustainedDays).toBe(10);
    expect(custom.maxQuerySamplesPerSecond).toBe(8);
    expect(custom.minAnalyzeSamples).toBe(1500);

    expect(() =>
      loadShardingReassessmentConfig({ MONGODB_SHARDING_GATE_STORAGE_PCT: "105" }),
    ).toThrow(ShardingReassessmentError);
    expect(() =>
      loadShardingReassessmentConfig({ MONGODB_SHARDING_QUERY_SAMPLING_MAX_PER_SEC: "0" }),
    ).toThrow(ShardingReassessmentError);
  });

  it("builds bounded configureQueryAnalyzer and analyzeShardKey commands for deferred candidates and rejects non-candidates", () => {
    const startSampling = buildConfigureQueryAnalyzerCommand({
      database: "daily_ev_news_agent",
      collection: "catalog_products",
      mode: "full",
      samplesPerSecond: 5,
    });
    expect(startSampling).toEqual({
      configureQueryAnalyzer: "daily_ev_news_agent.catalog_products",
      mode: "full",
      samplesPerSecond: 5,
    });

    const stopSampling = buildConfigureQueryAnalyzerCommand({
      database: "daily_ev_news_agent",
      collection: "catalog_products",
      mode: "off",
    });
    expect(stopSampling).toEqual({
      configureQueryAnalyzer: "daily_ev_news_agent.catalog_products",
      mode: "off",
    });

    const analyzeCmd = buildAnalyzeShardKeyCommand({
      database: "daily_ev_news_agent",
      collection: "catalog_products",
    });
    expect(analyzeCmd).toEqual({
      analyzeShardKey: "daily_ev_news_agent.catalog_products",
      key: { vendorCode: 1, id: 1 },
      keyCharacteristics: true,
      readWriteDistribution: true,
    });

    expect(() =>
      buildConfigureQueryAnalyzerCommand({
        database: "daily_ev_news_agent",
        collection: "sources",
        mode: "full",
        samplesPerSecond: 5,
      }),
    ).toThrow(/deferred-candidate/i);

    expect(() =>
      buildConfigureQueryAnalyzerCommand({
        database: "daily_ev_news_agent",
        collection: "catalog_products",
        mode: "full",
        samplesPerSecond: 50,
      }),
    ).toThrow(/samplesPerSecond/i);

    expect(() =>
      buildAnalyzeShardKeyCommand({
        database: "bad db!",
        collection: "catalog_products",
      }),
    ).toThrow(/database/i);

    expect(() =>
      buildAnalyzeShardKeyCommand({
        database: "daily_ev_news_agent",
        collection: "pipeline_logs",
      }),
    ).toThrow(/deferred-candidate/i);
  });

  it("evaluates all four activation gates deterministically", () => {
    const req = makeBaseRequest();
    const allMet = evaluateShardingActivationGates(req.activationGates, req.analyzeShardKey);
    expect(allMet.allMet).toBe(true);
    expect(allMet.unmetGateIds).toEqual([]);

    const unmet = evaluateShardingActivationGates(
      {
        ...req.activationGates,
        retentionArchivalApplied: false,
        wiredTigerCacheEvictionPressure: false,
        writeLoadTestReproduced: false,
      },
      {
        ...req.analyzeShardKey,
        sampleSize: 200,
        monotonicity: "monotonic",
      },
    );
    expect(unmet.allMet).toBe(false);
    expect(unmet.unmetGateIds).toEqual([
      "single-shard-capacity",
      "working-set-pressure",
      "write-throughput",
      "shard-key-quality",
    ]);
  });

  it("validates analyzeShardKey quality, uniqueness mitigations, cross-shard transactions, balancer, and failback plans", () => {
    const badKey = evaluateAnalyzeShardKeyReport({
      sampleSize: 500,
      cardinality: 10,
      maxFrequencyShare: 0.4,
      monotonicity: "monotonic",
      targetedReadPct: 45,
      targetedWritePct: 50,
    });
    expect(badKey.passed).toBe(false);
    expect(badKey.violations.length).toBeGreaterThanOrEqual(5);

    const uniquenessBlocked = evaluateUniquenessStrategy({
      collection: "posted_news",
      existingUniqueIndexes: [
        { name: "_id_", key: { _id: 1 }, unique: true },
        { name: "id_1", key: { id: 1 }, unique: true },
        { name: "dedupeKey_1", key: { dedupeKey: 1 }, unique: true },
      ],
      mitigations: [
        { indexName: "id_1", strategy: "proxy-unique-collection", verified: false, notes: "pending" },
      ],
    });
    expect(uniquenessBlocked.passed).toBe(false);
    expect(uniquenessBlocked.unmitigatedUniqueIndexes).toEqual(["id_1", "dedupeKey_1"]);

    const uniquenessPrefixOk = evaluateUniquenessStrategy({
      collection: "catalog_products",
      existingUniqueIndexes: [
        { name: "_id_", key: { _id: 1 }, unique: true },
        { name: "vendorCode_1_id_1", key: { vendorCode: 1, id: 1 }, unique: true },
      ],
      mitigations: [],
    });
    expect(uniquenessPrefixOk.passed).toBe(true);
    expect(uniquenessPrefixOk.unmitigatedUniqueIndexes).toEqual([]);

    const outboxTxnBlocked = evaluateCrossShardTransactionPolicy({
      collection: "event_outbox",
      readConcern: "local",
      writeConcern: "w1",
      journal: false,
      maxCommitTimeMs: 30000,
      crossShardSharePct: 45,
      coLocationStrategy: "",
    });
    expect(outboxTxnBlocked.passed).toBe(false);
    expect(outboxTxnBlocked.violations.some((item) => /event_outbox/i.test(item))).toBe(true);

    const outboxTxnOk = evaluateCrossShardTransactionPolicy({
      collection: "event_outbox",
      readConcern: "snapshot",
      writeConcern: "majority",
      journal: true,
      maxCommitTimeMs: 10000,
      crossShardSharePct: 2,
      coLocationStrategy: "Aggregate-keyed outbox with per-shard claim cursor.",
      partitionedClaimStrategy: "Per-shard due-event worker leases bounded by shard key range.",
    });
    expect(outboxTxnOk.passed).toBe(true);

    const badBalancer = evaluateBalancerPolicy({
      activeWindowStartUtc: "02:00",
      activeWindowStopUtc: "02:00",
      chunkSizeMb: 4,
      autoSplitEnabled: true,
      maxReplicationLagSecondsBeforePause: 90,
      drainingRunbookRef: "",
    });
    expect(badBalancer.passed).toBe(false);
    expect(badBalancer.violations.length).toBeGreaterThanOrEqual(4);

    const badFailback = evaluateFailbackPlan({
      method: "unshardCollection",
      backupChecksumVerified: false,
      reconciliationRequired: false,
      rpoSeconds: -1,
      rtoMinutes: 120,
      abortTriggers: ["only one trigger"],
    });
    expect(badFailback.passed).toBe(false);
    expect(badFailback.violations.length).toBeGreaterThanOrEqual(5);
  });

  it("defers when gates or pillars are unmet, requires human multi-role ADR approval for activation, and blocks self-approval", () => {
    const unmet = makeBaseRequest();
    unmet.activationGates.storageUtilizationPct = 20;
    const deferred = reassessMongoSharding(unmet);
    expect(deferred.status).toBe("deferred");
    expect(deferred.activationAllowed).toBe(false);
    expect(deferred.deploymentTarget).toBe("replica-set");
    expect(deferred.decisionDigest).toMatch(/^[a-f0-9]{64}$/);

    const ready = reassessMongoSharding(makeBaseRequest());
    expect(ready.status).toBe("ready-for-human-approval");
    expect(ready.activationAllowed).toBe(false);
    expect(ready.deploymentTarget).toBe("replica-set");

    const approvedReq = makeBaseRequest();
    approvedReq.adrApproval = {
      adrId: "ADR-0023",
      headSha: "da98573b755ad6ddcfc237624de60bea117f2104",
      approvedAt: "2026-12-31T01:00:00Z",
      approvers: [
        { role: "data-architect", verdict: "APPROVE" },
        { role: "technology-architect", verdict: "APPROVE" },
      ],
    };
    const approved = reassessMongoSharding(approvedReq);
    expect(approved.status).toBe("approved-for-activation");
    expect(approved.activationAllowed).toBe(true);
    expect(approved.deploymentTarget).toBe("sharded-cluster");

    const selfApproveReq = makeBaseRequest();
    selfApproveReq.adrApproval = {
      adrId: "ADR-0023",
      headSha: "da98573b755ad6ddcfc237624de60bea117f2104",
      approvedAt: "2026-12-31T01:00:00Z",
      approvers: [
        { role: "agent", verdict: "APPROVE" },
        { role: "data-architect", verdict: "APPROVE" },
      ],
    };
    expect(() => reassessMongoSharding(selfApproveReq)).toThrow(ShardingReassessmentError);

    const dupRoleReq = makeBaseRequest();
    dupRoleReq.adrApproval = {
      adrId: "ADR-0023",
      headSha: "da98573b755ad6ddcfc237624de60bea117f2104",
      approvedAt: "2026-12-31T01:00:00Z",
      approvers: [
        { role: "data-architect", verdict: "APPROVE" },
        { role: "data-architect", verdict: "APPROVE" },
      ],
    };
    expect(() => reassessMongoSharding(dupRoleReq)).toThrow(/distinct/i);
  });

  it("records reassessments idempotently and writes zero partial state on error", () => {
    const store = new InMemoryShardingReassessmentStore();
    const invalid = makeBaseRequest("sources");
    expect(() => store.record(invalid)).toThrow(ShardingReassessmentError);
    expect(store.list()).toHaveLength(0);

    const first = store.record(makeBaseRequest());
    const second = store.record(makeBaseRequest());
    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.decision.decisionDigest).toBe(first.decision.decisionDigest);
    expect(second.recordCount).toBe(1);
    expect(store.list()).toHaveLength(1);
  });

  it("runs the CLI entrypoint cleanly in dry-run and input modes and fails closed on invalid input", () => {
    const dryRun = runMongoShardingReassessmentCli(["--dry-run", "--collection", "cpo_comparison_lines"], {});
    expect(dryRun.exitCode).toBe(0);
    const parsedDry = JSON.parse(dryRun.output);
    expect(parsedDry.status).toBe("deferred");
    expect(parsedDry.activationAllowed).toBe(false);
    expect(parsedDry.commands.configureQueryAnalyzerStart.mode).toBe("full");
    expect(parsedDry.commands.configureQueryAnalyzerStop.mode).toBe("off");
    expect(parsedDry.commands.analyzeShardKey.analyzeShardKey).toBe("daily_ev_news_agent.cpo_comparison_lines");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "den21-sharding-"));
    try {
      const validFile = path.join(tmpDir, "valid.json");
      fs.writeFileSync(validFile, JSON.stringify(makeBaseRequest()), "utf8");
      const fromFile = runMongoShardingReassessmentCli(["--input", validFile], {});
      expect(fromFile.exitCode).toBe(0);
      expect(JSON.parse(fromFile.output).status).toBe("ready-for-human-approval");

      const badJsonFile = path.join(tmpDir, "bad.json");
      fs.writeFileSync(badJsonFile, "{not-json", "utf8");
      const badJson = runMongoShardingReassessmentCli(["--input", badJsonFile], {});
      expect(badJson.exitCode).toBe(1);

      const unknownCollection = runMongoShardingReassessmentCli(["--collection", "sources"], {});
      expect(unknownCollection.exitCode).toBe(1);

      const badFlag = runMongoShardingReassessmentCli(["--unknown-flag"], {});
      expect(badFlag.exitCode).toBe(1);

      const missingInput = runMongoShardingReassessmentCli(["--input"], {});
      expect(missingInput.exitCode).toBe(1);
      expect(JSON.parse(missingInput.output).code).toBe("missing_cli_value");

      const customDb = runMongoShardingReassessmentCli(
        ["--dry-run", "--database", "daily_ev_news_agent_staging", "--collection", "catalog_products"],
        {},
      );
      expect(customDb.exitCode).toBe(0);
      expect(JSON.parse(customDb.output).database).toBe("daily_ev_news_agent_staging");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces fail-closed validation on invalid modes, mitigations, failback methods, query sampling teardown, and ADR metadata", () => {
    expect(() =>
      buildConfigureQueryAnalyzerCommand({
        database: "daily_ev_news_agent",
        collection: "catalog_products",
        mode: "sampled" as "full",
        samplesPerSecond: 2,
      }),
    ).toThrow(/Unsupported configureQueryAnalyzer mode/i);

    expect(() =>
      evaluateUniquenessStrategy({
        collection: "catalog_products",
        existingUniqueIndexes: [{ name: "id_1", key: { id: 1 }, unique: true }],
        mitigations: [
          {
            indexName: "id_1",
            strategy: "drop-index" as "compound-prefix-migration",
            verified: true,
            notes: "invalid",
          },
        ],
      }),
    ).toThrow(/Unsupported uniqueness mitigation strategy/i);

    expect(() =>
      evaluateFailbackPlan({
        method: "manual-copy" as "unshardCollection",
        backupChecksumVerified: true,
        reconciliationRequired: true,
        rpoSeconds: 0,
        rtoMinutes: 30,
        abortTriggers: ["t1", "t2"],
      }),
    ).toThrow(/Unsupported failback method/i);

    const noTeardown = makeBaseRequest();
    noTeardown.querySampling.windowHours = 0.5;
    noTeardown.querySampling.teardownCommandPrepared = false;
    const deferredTeardown = reassessMongoSharding(noTeardown);
    expect(deferredTeardown.status).toBe("deferred");
    expect(deferredTeardown.pillars.querySampling.passed).toBe(false);
    expect(deferredTeardown.pillars.querySampling.violations).toHaveLength(2);

    const badAdrId = makeBaseRequest();
    badAdrId.adrApproval = {
      adrId: "BAD",
      headSha: "da98573b755ad6ddcfc237624de60bea117f2104",
      approvedAt: "2026-12-31T01:00:00Z",
      approvers: [
        { role: "data-architect", verdict: "APPROVE" },
        { role: "technology-architect", verdict: "APPROVE" },
      ],
    };
    expect(() => reassessMongoSharding(badAdrId)).toThrow(/ADR-XXXX/);

    const badSha = makeBaseRequest();
    badSha.adrApproval = { ...badAdrId.adrApproval, adrId: "ADR-0023", headSha: "short" };
    expect(() => reassessMongoSharding(badSha)).toThrow(/40-char SHA/);

    const badDate = makeBaseRequest();
    badDate.adrApproval = { ...badAdrId.adrApproval, adrId: "ADR-0023", approvedAt: "not-a-date" };
    expect(() => reassessMongoSharding(badDate)).toThrow(/ISO timestamp/);

    const oneApprover = makeBaseRequest();
    oneApprover.adrApproval = {
      ...badAdrId.adrApproval,
      adrId: "ADR-0023",
      approvers: [{ role: "data-architect", verdict: "APPROVE" }],
    };
    expect(() => reassessMongoSharding(oneApprover)).toThrow(/at least two/i);

    const rejectVerdict = makeBaseRequest();
    rejectVerdict.adrApproval = {
      ...badAdrId.adrApproval,
      adrId: "ADR-0023",
      approvers: [
        { role: "data-architect", verdict: "APPROVE" },
        { role: "technology-architect", verdict: "REQUEST_CHANGES" },
      ],
    };
    expect(() => reassessMongoSharding(rejectVerdict)).toThrow(/APPROVE verdict/);

    const badMetric = makeBaseRequest();
    badMetric.activationGates.storageUtilizationPct = Number.NaN;
    expect(() => reassessMongoSharding(badMetric)).toThrow(/finite number/i);
  });

  it("documents all PLAT-004 DoD topics in ADR-0023 and indexes it in docs/architecture/adr/README.md", () => {
    const adrPath = path.join(
      REPO_ROOT,
      "docs/architecture/ADR-0023-MONGODB-SHARDING-REASSESSMENT-AND-ACTIVATION-GATES.md",
    );
    expect(fs.existsSync(adrPath)).toBe(true);
    const adr = fs.readFileSync(adrPath, "utf8");

    for (const required of [
      "PLAT-004",
      "Status",
      "Proposed",
      "analyzeShardKey",
      "configureQueryAnalyzer",
      "query sampling",
      "uniqueness",
      "Cross-Shard Transaction",
      "Balancer",
      "Failback",
      "unshardCollection",
      "mongodump --oplog",
      "mongo:reconcile",
      "mongo:sharding-reassess",
      "```mermaid",
    ]) {
      expect(adr.toLowerCase()).toContain(required.toLowerCase());
    }

    const adrReadme = fs.readFileSync(path.join(REPO_ROOT, "docs/architecture/adr/README.md"), "utf8");
    expect(adrReadme).toContain("ADR-0023-MONGODB-SHARDING-REASSESSMENT-AND-ACTIVATION-GATES.md");

    for (const envFile of [".env.example", "nodejs/.env.example"]) {
      const content = fs.readFileSync(path.join(REPO_ROOT, envFile), "utf8");
      expect(content).toMatch(/^MONGODB_SHARDING_GATE_STORAGE_PCT=/m);
      expect(content).toMatch(/^MONGODB_SHARDING_GATE_STORAGE_DAYS=/m);
      expect(content).toMatch(/^MONGODB_SHARDING_GATE_SLO_DAYS=/m);
      expect(content).toMatch(/^MONGODB_SHARDING_QUERY_SAMPLING_MAX_PER_SEC=/m);
      expect(content).toMatch(/^MONGODB_SHARDING_MIN_ANALYZE_SAMPLES=/m);
    }
  });
});
