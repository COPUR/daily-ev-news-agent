import crypto from "node:crypto";
import type { EventConsumerAuditEntry } from "./consumerInbox.js";

export interface EventingSmokePorts {
  mutateAndEnqueueInvalid(): Promise<{
    rejected: boolean;
    errorCode: string;
    partialOutboxCount: number;
    partialCommandCount: number;
  }>;
  mutateAndEnqueueValid(input: { runKey: string; topic: string }): Promise<{
    commandId: string;
    runId: string;
    eventId: string;
    idempotencyKey: string;
    aggregateId: string;
    correlationId: string;
    topic: string;
    outboxStatus: string;
  }>;
  dispatchOutboxToKafka(): Promise<{
    claimed: number;
    dispatched: number;
    failed: number;
    dead: number;
    provider: string;
    outboxStatus: string;
    dispatchRuns: number;
    consumerOffsetRecorded: boolean;
  }>;
  consumeWithCrashAfterEffect(input: {
    topic: string;
    consumerGroup: string;
    consumerId: string;
    expectedEventId: string;
  }): Promise<{
    crashInjected: boolean;
    crashCode: string;
    offsetBeforeCrash: string;
    committedOffsetBeforeCrash: string | null;
    effectCountAfterCrash: number;
  }>;
  consumeAfterCrashRecovery(input: {
    topic: string;
    consumerGroup: string;
    consumerId: string;
    expectedEventId: string;
  }): Promise<{
    redeliveredOffset: string;
    outcome: "applied" | "deduplicated";
    effectApplied: boolean;
    committedOffset: string;
    effectCountAfterRecovery: number;
  }>;
  publishAndConsumeDuplicate(input: {
    topic: string;
    consumerGroup: string;
    consumerId: string;
    eventId: string;
    idempotencyKey: string;
    aggregateId: string;
    correlationId: string;
  }): Promise<{
    duplicateOffset: string;
    outcome: "applied" | "deduplicated";
    effectApplied: boolean;
    committedOffset: string;
    effectCountAfterDuplicate: number;
  }>;
  verifyDeadLetterAndReplayAudit(input: {
    runKey: string;
    topic: string;
    consumerGroup: string;
    consumerId: string;
  }): Promise<{
    eventId: string;
    idempotencyKey: string;
    deadLetterStatusBeforeReplay: string;
    replayOutcome: string;
    replayAuditId: string;
    deadLetterStatusAfterDispatch: string;
    replayedEffectCount: number;
    duplicateReplayIgnored: boolean;
  }>;
  collectAuditEvidence(input: {
    consumerGroup: string;
    correlationIds: string[];
    eventIds: string[];
  }): Promise<{
    consumerAudit: EventConsumerAuditEntry[];
    replayAudit: Array<Record<string, unknown>>;
    outboxStats: Record<string, number>;
  }>;
  writeEvidence?(evidence: EventingE2eSmokeEvidence): Promise<string | null>;
}

export interface EventingE2eSmokeRunOptions {
  runKey: string;
  topic: string;
  consumerGroup: string;
  primaryConsumerId?: string;
  recoveryConsumerId?: string;
}

export interface EventingE2eSmokeEvidence {
  schemaVersion: 1;
  runKey: string;
  topic: string;
  consumerGroup: string;
  startedAt: string;
  finishedAt: string;
  passed: true;
  businessMutation: {
    commandId: string;
    runId: string;
    eventId: string;
    idempotencyKey: string;
    aggregateId: string;
    correlationId: string;
    initialOutboxStatus: string;
    invalidMutationRejected: true;
    invalidMutationErrorCode: string;
    atomicRollbackVerified: true;
  };
  outboxDispatch: {
    claimed: number;
    dispatched: number;
    failed: number;
    dead: number;
    provider: string;
    outboxStatus: string;
    dispatchRuns: number;
    consumerOffsetRecorded: boolean;
  };
  redeliveryAndCrashProof: {
    authoritativeEffectCount: number;
    crashAfterEffectInjected: boolean;
    crashCode: string;
    offsetBeforeCrash: string;
    committedOffsetBeforeCrash: string | null;
    effectCountAfterCrash: number;
    redeliveredOffset: string;
    crashRedeliveryDeduplicated: boolean;
    committedOffsetAfterRecovery: string;
    effectCountAfterRecovery: number;
    duplicateKafkaOffset: string;
    duplicateIgnored: boolean;
    committedOffsetAfterDuplicate: string;
    effectCountAfterDuplicate: number;
  };
  deadLetterReplayProof: {
    eventId: string;
    idempotencyKey: string;
    deadLetterStatusBeforeReplay: string;
    replayOutcome: string;
    replayAuditId: string;
    deadLetterStatusAfterDispatch: string;
    replayedEffectCount: number;
    duplicateReplayIgnored: boolean;
  };
  auditTrail: {
    consumerAuditCount: number;
    replayAuditCount: number;
    consumerAudit: EventConsumerAuditEntry[];
    replayAudit: Array<Record<string, unknown>>;
    outboxStats: Record<string, number>;
  };
  evidenceSha256: string;
  evidencePath: string | null;
}

function assertInvariant(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Eventing E2E smoke invariant failed: ${message}`);
  }
}

export class EventingE2eSmokeOrchestrator {
  constructor(
    private readonly ports: EventingSmokePorts,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async run(options: EventingE2eSmokeRunOptions): Promise<EventingE2eSmokeEvidence> {
    const runKey = String(options.runKey || "").trim();
    const topic = String(options.topic || "").trim();
    const consumerGroup = String(options.consumerGroup || "").trim();
    assertInvariant(runKey.length > 0, "runKey must be non-empty.");
    assertInvariant(topic.length > 0, "topic must be non-empty.");
    assertInvariant(consumerGroup.length > 0, "consumerGroup must be non-empty.");

    const primaryConsumerId = String(options.primaryConsumerId || `smoke-primary-${runKey}`).trim();
    const recoveryConsumerId = String(options.recoveryConsumerId || `smoke-recovery-${runKey}`).trim();
    const startedAt = this.now().toISOString();

    const invalidCheck = await this.ports.mutateAndEnqueueInvalid();
    assertInvariant(invalidCheck.rejected, "invalid business mutation must fail closed.");
    assertInvariant(
      invalidCheck.partialOutboxCount === 0 && invalidCheck.partialCommandCount === 0,
      `invalid mutation wrote partial state (outbox=${invalidCheck.partialOutboxCount}, command=${invalidCheck.partialCommandCount}).`,
    );

    const mutation = await this.ports.mutateAndEnqueueValid({ runKey, topic });
    assertInvariant(Boolean(mutation.eventId && mutation.idempotencyKey), "valid mutation must emit eventId and idempotencyKey.");
    assertInvariant(mutation.outboxStatus === "pending", `expected pending outbox status, received '${mutation.outboxStatus}'.`);

    const dispatch = await this.ports.dispatchOutboxToKafka();
    assertInvariant(dispatch.dispatched >= 1, "outbox dispatcher must dispatch at least one event.");
    assertInvariant(dispatch.failed === 0 && dispatch.dead === 0, "outbox dispatch must not fail or dead-letter valid event.");
    assertInvariant(dispatch.provider === "kafka", `expected kafka dispatch provider, received '${dispatch.provider}'.`);
    assertInvariant(dispatch.outboxStatus === "dispatched", `expected dispatched outbox status, received '${dispatch.outboxStatus}'.`);
    assertInvariant(dispatch.consumerOffsetRecorded, "outbox dispatch must record consumer offset.");

    const crash = await this.ports.consumeWithCrashAfterEffect({
      topic,
      consumerGroup,
      consumerId: primaryConsumerId,
      expectedEventId: mutation.eventId,
    });
    assertInvariant(crash.crashInjected, "crash-after-effect must be injected before offset commit.");
    assertInvariant(
      crash.committedOffsetBeforeCrash === null,
      `offset must remain uncommitted after crash-before-ack (found '${crash.committedOffsetBeforeCrash}').`,
    );
    assertInvariant(
      crash.effectCountAfterCrash === 1,
      `authoritative effect count after crash must be 1, found ${crash.effectCountAfterCrash}.`,
    );

    const recovery = await this.ports.consumeAfterCrashRecovery({
      topic,
      consumerGroup,
      consumerId: recoveryConsumerId,
      expectedEventId: mutation.eventId,
    });
    assertInvariant(
      recovery.effectCountAfterRecovery === 1,
      `authoritative effect count after crash recovery must be 1, found ${recovery.effectCountAfterRecovery}.`,
    );
    assertInvariant(
      recovery.outcome === "deduplicated" && !recovery.effectApplied,
      "crash redelivery must be deduplicated without re-applying the authoritative effect.",
    );
    assertInvariant(Boolean(recovery.committedOffset), "crash recovery consumer must commit Kafka offset.");

    const duplicate = await this.ports.publishAndConsumeDuplicate({
      topic,
      consumerGroup,
      consumerId: recoveryConsumerId,
      eventId: mutation.eventId,
      idempotencyKey: mutation.idempotencyKey,
      aggregateId: mutation.aggregateId,
      correlationId: mutation.correlationId,
    });
    assertInvariant(
      duplicate.effectCountAfterDuplicate === 1,
      `authoritative effect count after duplicate delivery must be 1, found ${duplicate.effectCountAfterDuplicate}.`,
    );
    assertInvariant(
      duplicate.outcome === "deduplicated" && !duplicate.effectApplied,
      "duplicate Kafka message must be suppressed without re-applying the authoritative effect.",
    );
    assertInvariant(Boolean(duplicate.committedOffset), "duplicate consumer must advance Kafka offset.");

    const dlqReplay = await this.ports.verifyDeadLetterAndReplayAudit({
      runKey,
      topic,
      consumerGroup,
      consumerId: recoveryConsumerId,
    });
    assertInvariant(
      dlqReplay.deadLetterStatusBeforeReplay === "dead",
      `expected dead-letter status 'dead' before replay, received '${dlqReplay.deadLetterStatusBeforeReplay}'.`,
    );
    assertInvariant(
      dlqReplay.replayOutcome === "requeued" && Boolean(dlqReplay.replayAuditId),
      "dead-letter replay must requeue event and emit replay audit id.",
    );
    assertInvariant(
      dlqReplay.deadLetterStatusAfterDispatch === "resolved",
      `expected dead-letter status 'resolved' after dispatch, received '${dlqReplay.deadLetterStatusAfterDispatch}'.`,
    );
    assertInvariant(
      dlqReplay.replayedEffectCount === 1,
      `authoritative effect count for replayed dead-letter event must be 1, found ${dlqReplay.replayedEffectCount}.`,
    );
    assertInvariant(dlqReplay.duplicateReplayIgnored, "duplicate delivery of replayed event must be ignored.");

    const audit = await this.ports.collectAuditEvidence({
      consumerGroup,
      correlationIds: [mutation.correlationId],
      eventIds: [mutation.eventId, dlqReplay.eventId],
    });
    const decisions = new Set(audit.consumerAudit.map((entry) => entry.decision));
    assertInvariant(decisions.has("applied"), "consumer audit trail must include 'applied' decision.");
    assertInvariant(
      decisions.has("crash_redelivery_deduplicated"),
      "consumer audit trail must include 'crash_redelivery_deduplicated' decision.",
    );
    assertInvariant(
      decisions.has("duplicate_ignored"),
      "consumer audit trail must include 'duplicate_ignored' decision.",
    );
    assertInvariant(
      audit.replayAudit.length >= 1,
      "dead-letter replay audit trail must contain at least one persisted record.",
    );

    const finishedAt = this.now().toISOString();
    const canonicalBody = {
      schemaVersion: 1 as const,
      runKey,
      topic,
      consumerGroup,
      startedAt,
      finishedAt,
      passed: true as const,
      businessMutation: {
        commandId: mutation.commandId,
        runId: mutation.runId,
        eventId: mutation.eventId,
        idempotencyKey: mutation.idempotencyKey,
        aggregateId: mutation.aggregateId,
        correlationId: mutation.correlationId,
        initialOutboxStatus: mutation.outboxStatus,
        invalidMutationRejected: true as const,
        invalidMutationErrorCode: invalidCheck.errorCode,
        atomicRollbackVerified: true as const,
      },
      outboxDispatch: dispatch,
      redeliveryAndCrashProof: {
        authoritativeEffectCount: duplicate.effectCountAfterDuplicate,
        crashAfterEffectInjected: crash.crashInjected,
        crashCode: crash.crashCode,
        offsetBeforeCrash: crash.offsetBeforeCrash,
        committedOffsetBeforeCrash: crash.committedOffsetBeforeCrash,
        effectCountAfterCrash: crash.effectCountAfterCrash,
        redeliveredOffset: recovery.redeliveredOffset,
        crashRedeliveryDeduplicated: recovery.outcome === "deduplicated" && !recovery.effectApplied,
        committedOffsetAfterRecovery: recovery.committedOffset,
        effectCountAfterRecovery: recovery.effectCountAfterRecovery,
        duplicateKafkaOffset: duplicate.duplicateOffset,
        duplicateIgnored: duplicate.outcome === "deduplicated" && !duplicate.effectApplied,
        committedOffsetAfterDuplicate: duplicate.committedOffset,
        effectCountAfterDuplicate: duplicate.effectCountAfterDuplicate,
      },
      deadLetterReplayProof: dlqReplay,
      auditTrail: {
        consumerAuditCount: audit.consumerAudit.length,
        replayAuditCount: audit.replayAudit.length,
        consumerAudit: audit.consumerAudit,
        replayAudit: audit.replayAudit,
        outboxStats: audit.outboxStats,
      },
    };

    const evidenceSha256 = crypto
      .createHash("sha256")
      .update(JSON.stringify(canonicalBody))
      .digest("hex");

    const evidence: EventingE2eSmokeEvidence = {
      ...canonicalBody,
      evidenceSha256,
      evidencePath: null,
    };

    if (this.ports.writeEvidence) {
      evidence.evidencePath = await this.ports.writeEvidence(evidence);
    }

    return evidence;
  }
}
