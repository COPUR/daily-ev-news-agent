import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import { mongoDistributionPolicy } from "../../../src/infrastructure/mongodb/distributionPolicy.js";
import { authoritativeMongoModels } from "../../../src/infrastructure/mongodb/models.js";
import {
  buildAnalyzeShardKeyCommand,
  buildConfigureQueryAnalyzerCommand,
  InMemoryShardingReassessmentStore,
  reassessMongoSharding,
  ShardingReassessmentError,
  type ShardingReassessmentDecision,
  type ShardingReassessmentRequest,
} from "../../../src/infrastructure/mongodb/shardingReassessment.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den21State = {
  store: InMemoryShardingReassessmentStore;
  deferredDecision: ShardingReassessmentDecision | null;
  readyDecision: ShardingReassessmentDecision | null;
  rejectedErrors: ShardingReassessmentError[];
  firstRecord: { decision: ShardingReassessmentDecision; deduplicated: boolean; recordCount: number } | null;
  secondRecord: { decision: ShardingReassessmentDecision; deduplicated: boolean; recordCount: number } | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den21State>();

function getState(world: DenAcceptanceWorld): Den21State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den21State = {
    store: new InMemoryShardingReassessmentStore(),
    deferredDecision: null,
    readyDecision: null,
    rejectedErrors: [],
    firstRecord: null,
    secondRecord: null,
  };
  states.set(world, created);
  return created;
}

function buildSatisfiedRequest(collection: string): ShardingReassessmentRequest {
  return {
    database: "daily_ev_news_agent",
    collection,
    activationGates: {
      storageUtilizationPct: 78,
      storageSustainedDays: 21,
      retentionArchivalApplied: true,
      readSloBreachSustainedDays: 10,
      indexTuningAndVerticalScalingApplied: true,
      wiredTigerCacheEvictionPressure: true,
      writeSloBreachSustainedDays: 9,
      batchingRetentionVerticalScalingApplied: true,
      writeLoadTestReproduced: true,
    },
    querySampling: {
      samplesPerSecond: 5,
      windowHours: 48,
      teardownCommandPrepared: true,
    },
    analyzeShardKey: {
      sampleSize: 2500,
      cardinality: 1200,
      maxFrequencyShare: 0.04,
      monotonicity: "not monotonic",
      targetedReadPct: 92,
      targetedWritePct: 96,
    },
    existingUniqueIndexes: [
      { name: "id_1", key: { id: 1 }, unique: true },
    ],
    uniquenessMitigations: [
      {
        indexName: "id_1",
        strategy: "compound-prefix-migration",
        verified: true,
        notes: "Migrate unique index to { cpoKey: 1, id: 1 } before shardCollection.",
      },
    ],
    transactions: {
      readConcern: "snapshot",
      writeConcern: "majority",
      journal: true,
      maxCommitTimeMs: 12000,
      crossShardSharePct: 3,
      coLocationStrategy: "Co-locate comparison headers and lines by cpoKey.",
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
        "p95 write latency > 250ms sustained for 10m",
        "replication lag > 30s or balancer stall > 15m",
      ],
    },
  };
}

Given("the repository MongoDB distribution policy with 57 classified collections and 17 deferred candidates", function () {
  const classified = mongoDistributionPolicy.groups.flatMap((group) => group.collections);
  assert.equal(authoritativeMongoModels.length, 57);
  assert.equal(new Set(classified).size, 57);
  assert.equal(mongoDistributionPolicy.candidates.length, 17);
  assert.equal(mongoDistributionPolicy.shardingDecision, "deferred");
});

When(
  "a sharding reassessment runs for candidate {string} with unmet activation gates and then with all activation gates and six governance pillars satisfied",
  function (collection: string) {
    const state = getState(this as DenAcceptanceWorld);

    const sampleCmd = buildConfigureQueryAnalyzerCommand({
      database: "daily_ev_news_agent",
      collection,
      mode: "full",
      samplesPerSecond: 5,
    });
    assert.equal(sampleCmd.configureQueryAnalyzer, `daily_ev_news_agent.${collection}`);

    const analyzeCmd = buildAnalyzeShardKeyCommand({
      database: "daily_ev_news_agent",
      collection,
    });
    assert.equal(analyzeCmd.analyzeShardKey, `daily_ev_news_agent.${collection}`);

    const unmetReq = buildSatisfiedRequest(collection);
    unmetReq.activationGates.storageUtilizationPct = 18;
    unmetReq.activationGates.storageSustainedDays = 2;
    unmetReq.activationGates.readSloBreachSustainedDays = 0;
    unmetReq.activationGates.writeSloBreachSustainedDays = 0;

    state.deferredDecision = reassessMongoSharding(unmetReq);
    state.readyDecision = reassessMongoSharding(buildSatisfiedRequest(collection));
  },
);

Then("the unmet run keeps sharding deferred on {string} with explicit unmet gates", function (expectedTarget: string) {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.deferredDecision);
  assert.equal(state.deferredDecision.status, "deferred");
  assert.equal(state.deferredDecision.activationAllowed, false);
  assert.equal(state.deferredDecision.deploymentTarget, expectedTarget);
  assert.ok(state.deferredDecision.gates.unmetGateIds.includes("single-shard-capacity"));
  assert.ok(state.deferredDecision.gates.unmetGateIds.includes("working-set-pressure"));
  assert.ok(state.deferredDecision.gates.unmetGateIds.includes("write-throughput"));
});

Then(
  "the satisfied run validates analyzeShardKey, query sampling, uniqueness, transactions, balancer, failback, and ADR-0023 without self-approval",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.readyDecision);
    assert.equal(state.readyDecision.status, "ready-for-human-approval");
    assert.equal(state.readyDecision.activationAllowed, false);
    assert.equal(state.readyDecision.gates.allMet, true);
    assert.equal(state.readyDecision.pillars.querySampling.passed, true);
    assert.equal(state.readyDecision.pillars.analyzeShardKey.passed, true);
    assert.equal(state.readyDecision.pillars.uniqueness.passed, true);
    assert.equal(state.readyDecision.pillars.transactions.passed, true);
    assert.equal(state.readyDecision.pillars.balancer.passed, true);
    assert.equal(state.readyDecision.pillars.failback.passed, true);

    const adrPath = path.resolve(
      process.cwd(),
      "..",
      "docs/architecture/ADR-0023-MONGODB-SHARDING-REASSESSMENT-AND-ACTIVATION-GATES.md",
    );
    assert.equal(fs.existsSync(adrPath), true, "ADR-0023 must exist");
    const adrContent = fs.readFileSync(adrPath, "utf8");
    for (const token of ["analyzeShardKey", "configureQueryAnalyzer", "uniqueness", "transaction", "balancer", "failback"]) {
      assert.ok(adrContent.toLowerCase().includes(token.toLowerCase()), `ADR-0023 must document ${token}`);
    }
  },
);

Given("a clean sharding reassessment store", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.store = new InMemoryShardingReassessmentStore();
  state.rejectedErrors = [];
});

When(
  "invalid reassessment inputs for an unsharded collection, an excessive query sampling rate, or an automated self-approval are submitted",
  function () {
    const state = getState(this as DenAcceptanceWorld);

    const unshardedReq = buildSatisfiedRequest("sources");
    const highRateReq = buildSatisfiedRequest("cpo_comparison_lines");
    highRateReq.querySampling.samplesPerSecond = 250;
    const selfApprovedReq = buildSatisfiedRequest("cpo_comparison_lines");
    selfApprovedReq.adrApproval = {
      adrId: "ADR-0023",
      headSha: "da98573b755ad6ddcfc237624de60bea117f2104",
      approvedAt: "2026-12-31T00:00:00Z",
      approvers: [
        { role: "agent", verdict: "APPROVE" },
        { role: "automation", verdict: "APPROVE" },
      ],
    };

    for (const invalid of [unshardedReq, highRateReq, selfApprovedReq]) {
      try {
        state.store.record(invalid);
      } catch (error) {
        if (error instanceof ShardingReassessmentError) {
          state.rejectedErrors.push(error);
        } else {
          throw error;
        }
      }
    }
  },
);

Then("each invalid request fails closed with an explicit ShardingReassessmentError and zero records are persisted", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.rejectedErrors.length, 3);
  assert.equal(state.store.list().length, 0);
});

Given("a sharding reassessment for candidate {string} has already been recorded", function (collection: string) {
  const state = getState(this as DenAcceptanceWorld);
  state.store = new InMemoryShardingReassessmentStore();
  state.firstRecord = state.store.record(buildSatisfiedRequest(collection));
});

When("the identical reassessment request is executed again", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.secondRecord = state.store.record(buildSatisfiedRequest("cpo_comparison_lines"));
});

Then("the second execution returns the exact same decisionDigest with deduplicated true and zero duplicate records", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.firstRecord);
  assert.ok(state.secondRecord);
  assert.equal(state.firstRecord.deduplicated, false);
  assert.equal(state.secondRecord.deduplicated, true);
  assert.equal(state.secondRecord.decision.decisionDigest, state.firstRecord.decision.decisionDigest);
  assert.equal(state.secondRecord.recordCount, 1);
  assert.equal(state.store.list().length, 1);
});
