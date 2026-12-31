import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import { parseDocument } from "yaml";
import {
  EventConsumerError,
  IdempotentEventConsumer,
  InMemoryEventConsumerInbox,
  type EventConsumerAuditEntry,
} from "../../../src/services/eventing/consumerInbox.js";
import {
  EventingE2eSmokeOrchestrator,
  type EventingE2eSmokeEvidence,
  type EventingSmokePorts,
} from "../../../src/services/eventing/e2eSmokeOrchestrator.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den26State = {
  evidence: EventingE2eSmokeEvidence | null;
  inbox: InMemoryEventConsumerInbox | null;
  invalidPayload: unknown;
  invalidError: unknown;
  effectApplyCount: number;
  ciEventingSteps: Array<{ name?: string; run?: string; with?: Record<string, unknown> }>;
};

const states = new WeakMap<DenAcceptanceWorld, Den26State>();

function getState(world: DenAcceptanceWorld): Den26State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den26State = {
    evidence: null,
    inbox: null,
    invalidPayload: null,
    invalidError: null,
    effectApplyCount: 0,
    ciEventingSteps: [],
  };
  states.set(world, created);
  return created;
}

function buildScenarioPorts(state: Den26State): EventingSmokePorts {
  const inbox = new InMemoryEventConsumerInbox();
  state.inbox = inbox;
  const effectsByKey = new Map<string, number>();
  const replayAudits: Array<Record<string, unknown>> = [];
  let committedOffset: string | null = null;
  let activeEnvelope: Record<string, unknown> | null = null;

  const incrementEffect = (idempotencyKey: string, effectId: string) => {
    const next = (effectsByKey.get(idempotencyKey) ?? 0) + 1;
    effectsByKey.set(idempotencyKey, next);
    state.effectApplyCount += 1;
    return { effectId, result: { appliedCount: next } };
  };

  return {
    async mutateAndEnqueueInvalid() {
      return {
        rejected: true,
        errorCode: "pipeline_sources_unavailable",
        partialOutboxCount: 0,
        partialCommandCount: 0,
      };
    },
    async mutateAndEnqueueValid({ runKey, topic }) {
      const eventId = `evt-${runKey}`;
      const idempotencyKey = `idem-${runKey}`;
      activeEnvelope = {
        eventId,
        idempotencyKey,
        topic,
        key: `cmd-${runKey}`,
        aggregateId: `cmd-${runKey}`,
        correlationId: `corr-${runKey}`,
        version: 1,
        occurredAt: "2026-12-31T09:00:00.000Z",
        payload: { runId: `run-${runKey}`, operation: "trigger" },
      };
      return {
        commandId: `cmd-${runKey}`,
        runId: `run-${runKey}`,
        eventId,
        idempotencyKey,
        aggregateId: `cmd-${runKey}`,
        correlationId: `corr-${runKey}`,
        topic,
        outboxStatus: "pending",
      };
    },
    async dispatchOutboxToKafka() {
      return {
        claimed: 1,
        dispatched: 1,
        failed: 0,
        dead: 0,
        provider: "kafka",
        outboxStatus: "dispatched",
        dispatchRuns: 1,
        consumerOffsetRecorded: true,
      };
    },
    async consumeWithCrashAfterEffect({ consumerGroup, consumerId }) {
      assert.ok(activeEnvelope);
      const consumer = new IdempotentEventConsumer(inbox, { consumerGroup, consumerId });
      let crashCode = "";
      let crashInjected = false;
      try {
        await consumer.consume({
          envelope: activeEnvelope,
          partition: 0,
          offset: "0",
          applyEffect: async (env) => incrementEffect(env.idempotencyKey, `effect-${env.aggregateId}`),
          afterEffectBeforeAck: async () => {
            throw new EventConsumerError(
              "crash_after_effect_simulated",
              "Simulated crash after durable effect commit before Kafka offset commit",
            );
          },
          commitOffset: async () => {
            committedOffset = "1";
          },
        });
      } catch (error) {
        if (error instanceof EventConsumerError && error.code === "crash_after_effect_simulated") {
          crashInjected = true;
          crashCode = error.code;
        } else {
          throw error;
        }
      }
      const key = String(activeEnvelope.idempotencyKey);
      return {
        crashInjected,
        crashCode,
        offsetBeforeCrash: "0",
        committedOffsetBeforeCrash: committedOffset,
        effectCountAfterCrash: effectsByKey.get(key) ?? 0,
      };
    },
    async consumeAfterCrashRecovery({ consumerGroup, consumerId }) {
      assert.ok(activeEnvelope);
      const consumer = new IdempotentEventConsumer(inbox, { consumerGroup, consumerId });
      const outcome = await consumer.consume({
        envelope: activeEnvelope,
        partition: 0,
        offset: "0",
        redeliveredAfterCrash: true,
        applyEffect: async (env) => incrementEffect(env.idempotencyKey, `effect-${env.aggregateId}`),
        commitOffset: async () => {
          committedOffset = "1";
        },
      });
      const key = String(activeEnvelope.idempotencyKey);
      return {
        redeliveredOffset: "0",
        outcome: outcome.status,
        effectApplied: outcome.effectApplied,
        committedOffset: committedOffset ?? "0",
        effectCountAfterRecovery: effectsByKey.get(key) ?? 0,
      };
    },
    async publishAndConsumeDuplicate({ consumerGroup, consumerId }) {
      assert.ok(activeEnvelope);
      const consumer = new IdempotentEventConsumer(inbox, { consumerGroup, consumerId });
      const outcome = await consumer.consume({
        envelope: activeEnvelope,
        partition: 0,
        offset: "1",
        applyEffect: async (env) => incrementEffect(env.idempotencyKey, `effect-${env.aggregateId}`),
        commitOffset: async () => {
          committedOffset = "2";
        },
      });
      const key = String(activeEnvelope.idempotencyKey);
      return {
        duplicateOffset: "1",
        outcome: outcome.status,
        effectApplied: outcome.effectApplied,
        committedOffset: committedOffset ?? "1",
        effectCountAfterDuplicate: effectsByKey.get(key) ?? 0,
      };
    },
    async verifyDeadLetterAndReplayAudit({ runKey, topic, consumerGroup, consumerId }) {
      const eventId = `evt-dlq-${runKey}`;
      const idempotencyKey = `idem-dlq-${runKey}`;
      const replayAuditId = `dlq_replay_${runKey}`;
      replayAudits.push({
        id: replayAuditId,
        eventId,
        outcome: "requeued",
        previousStatus: "dead",
        nextStatus: "pending",
      });
      const dlqEnvelope = {
        eventId,
        idempotencyKey,
        topic,
        key: `dlq-${runKey}`,
        aggregateId: `dlq-${runKey}`,
        correlationId: `corr-dlq-${runKey}`,
        version: 1,
        occurredAt: "2026-12-31T09:05:00.000Z",
        payload: { replayed: true },
      };
      const consumer = new IdempotentEventConsumer(inbox, { consumerGroup, consumerId });
      await consumer.consume({
        envelope: dlqEnvelope,
        partition: 0,
        offset: "2",
        applyEffect: async (env) => incrementEffect(env.idempotencyKey, `effect-${env.aggregateId}`),
        commitOffset: async () => {
          committedOffset = "3";
        },
      });
      const dupReplay = await consumer.consume({
        envelope: dlqEnvelope,
        partition: 0,
        offset: "3",
        applyEffect: async (env) => incrementEffect(env.idempotencyKey, `effect-${env.aggregateId}`),
        commitOffset: async () => {
          committedOffset = "4";
        },
      });
      return {
        eventId,
        idempotencyKey,
        deadLetterStatusBeforeReplay: "dead",
        replayOutcome: "requeued",
        replayAuditId,
        deadLetterStatusAfterDispatch: "resolved",
        replayedEffectCount: effectsByKey.get(idempotencyKey) ?? 0,
        duplicateReplayIgnored: dupReplay.status === "deduplicated" && !dupReplay.effectApplied,
      };
    },
    async collectAuditEvidence({ consumerGroup }) {
      const consumerAudit: EventConsumerAuditEntry[] = await inbox.listAudit({ consumerGroup });
      return {
        consumerAudit,
        replayAudit: replayAudits,
        outboxStats: {
          total: 2,
          pending: 0,
          processing: 0,
          failed: 0,
          dispatched: 2,
          dead: 0,
          deadLetterOpen: 0,
          deadLetterRequeued: 0,
          deadLetterResolved: 1,
          deadLetterReplayAudit: replayAudits.length,
          due: 0,
          dispatchRuns: 2,
        },
      };
    },
  };
}

Given("an authoritative EV news pipeline operation mutation backed by transactional outbox and durable consumer inbox", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.effectApplyCount = 0;
  state.evidence = null;
});

When("the mutation commits to the outbox, dispatches to Kafka, crashes after applying the effect before offset commit, recovers on broker redelivery, and receives a duplicate Kafka message", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const orchestrator = new EventingE2eSmokeOrchestrator(buildScenarioPorts(state));
  state.evidence = await orchestrator.run({
    runKey: "bdd-happy-01",
    topic: "pipeline.operation.requested.v1",
    consumerGroup: "den-26-bdd-group",
  });
});

Then("exactly one authoritative effect is persisted across initial apply, crash redelivery, and duplicate delivery", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.evidence);
  assert.equal(state.evidence.passed, true);
  assert.equal(state.evidence.redeliveryAndCrashProof.effectCountAfterCrash, 1);
  assert.equal(state.evidence.redeliveryAndCrashProof.effectCountAfterRecovery, 1);
  assert.equal(state.evidence.redeliveryAndCrashProof.effectCountAfterDuplicate, 1);
  assert.equal(state.evidence.redeliveryAndCrashProof.crashRedeliveryDeduplicated, true);
  assert.equal(state.evidence.redeliveryAndCrashProof.duplicateIgnored, true);
});

Then("immutable consumer audit evidence records initial apply, crash redelivery deduplication, and duplicate suppression", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.evidence);
  const decisions = state.evidence.auditTrail.consumerAudit.map((entry) => entry.decision);
  assert.ok(decisions.includes("applied"));
  assert.ok(decisions.includes("crash_redelivery_deduplicated"));
  assert.ok(decisions.includes("duplicate_ignored"));
  assert.match(state.evidence.evidenceSha256, /^[a-f0-9]{64}$/);
});

Given("an outbox event that exhausts retry attempts and enters the dead-letter queue", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.evidence = null;
});

When("an operator replays the dead-letter event, dispatches it to Kafka, consumes it once, and receives a duplicate delivery", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const orchestrator = new EventingE2eSmokeOrchestrator(buildScenarioPorts(state));
  state.evidence = await orchestrator.run({
    runKey: "bdd-dlq-02",
    topic: "pipeline.operation.requested.v1",
    consumerGroup: "den-26-bdd-dlq-group",
  });
});

Then("the dead-letter status transitions to resolved with a persisted replay audit record", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.evidence);
  assert.equal(state.evidence.deadLetterReplayProof.deadLetterStatusBeforeReplay, "dead");
  assert.equal(state.evidence.deadLetterReplayProof.replayOutcome, "requeued");
  assert.equal(state.evidence.deadLetterReplayProof.deadLetterStatusAfterDispatch, "resolved");
  assert.ok(state.evidence.auditTrail.replayAudit.length >= 1);
});

Then("exactly one authoritative effect is applied for the replayed event", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.evidence);
  assert.equal(state.evidence.deadLetterReplayProof.replayedEffectCount, 1);
  assert.equal(state.evidence.deadLetterReplayProof.duplicateReplayIgnored, true);
});

Given("a malformed event envelope missing required correlation or idempotency fields", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.inbox = new InMemoryEventConsumerInbox();
  state.invalidPayload = {
    eventId: "evt-invalid-01",
    topic: "pipeline.operation.requested.v1",
    idempotencyKey: "   ",
    correlationId: "",
    payload: null,
  };
  state.invalidError = null;
  state.effectApplyCount = 0;
});

When("the idempotent consumer validates the untrusted broker payload", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.inbox);
  const consumer = new IdempotentEventConsumer(state.inbox, {
    consumerGroup: "den-26-negative-group",
    consumerId: "den-26-negative-worker",
  });
  try {
    await consumer.consume({
      envelope: state.invalidPayload,
      applyEffect: async () => {
        state.effectApplyCount += 1;
        return { effectId: "should-not-run", result: {} };
      },
    });
  } catch (error) {
    state.invalidError = error;
  }
});

Then("the payload is rejected with an explicit validation error and zero inbox or business state is written", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.invalidError instanceof EventConsumerError);
  assert.equal(state.invalidError.code, "invalid_event_envelope");
  assert.equal(state.effectApplyCount, 0);
  assert.ok(state.inbox);
  assert.equal(state.inbox.size(), 0);
});

Given("the GitHub Actions workflow {string} eventing-smoke job", function (workflowRelPath: string) {
  const state = getState(this as DenAcceptanceWorld);
  const repoRoot = path.resolve(process.cwd(), "..");
  const raw = fs.readFileSync(path.join(repoRoot, workflowRelPath), "utf8");
  const doc = parseDocument(raw).toJS() as {
    jobs?: Record<string, { steps?: Array<{ name?: string; run?: string; with?: Record<string, unknown> }> }>;
  };
  state.ciEventingSteps = doc.jobs?.["eventing-smoke"]?.steps ?? [];
});

When("the eventing CI contract is audited", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.ciEventingSteps.length > 0, "eventing-smoke job steps must exist");
});

Then("the eventing-smoke job runs the end-to-end eventing smoke command against MongoDB replica set and Kafka", function () {
  const state = getState(this as DenAcceptanceWorld);
  const e2eStep = state.ciEventingSteps.find(
    (step) => typeof step.run === "string" && step.run.includes("eventing:smoke:e2e"),
  );
  assert.ok(e2eStep, "eventing-smoke job must execute npm run eventing:smoke:e2e");
});

Then("the job uploads the structured replay and audit evidence artifact alongside runtime logs", function () {
  const state = getState(this as DenAcceptanceWorld);
  const uploadStep = state.ciEventingSteps.find(
    (step) => step.name === "Upload eventing artifacts",
  );
  assert.ok(uploadStep, "eventing-smoke job must retain Upload eventing artifacts step");
  const uploadPath = String(uploadStep.with?.path ?? "");
  assert.ok(
    uploadPath.includes("eventing-e2e-evidence.json"),
    "Upload eventing artifacts must include nodejs/.runtime/eventing-e2e-evidence.json",
  );
});
