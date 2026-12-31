import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { env } from "../config/env.js";
import { RunStatus, RunTrigger, SourceType } from "../domain/persistence.js";
import { KafkaEventConsumerAdapter } from "../infrastructure/kafka/kafkaEventConsumer.js";
import {
  connectToDatabase,
  disconnectFromDatabase,
  ensureMongoIndexes,
} from "../infrastructure/mongodb/connection.js";
import { MongoEventConsumerInboxAdapter } from "../infrastructure/mongodb/eventConsumerInboxAdapter.js";
import {
  EventConsumerOffsetModel,
  EventDeadLetterModel,
  EventOutboxModel,
  PipelineOperationAuditModel,
  PipelineOperationCommandModel,
  PipelineRunModel,
  SourceModel,
} from "../infrastructure/mongodb/models.js";
import {
  closeAllEventBrokerPublishers,
  type EventBrokerPublisher,
} from "../services/eventing/broker.js";
import {
  EventConsumerError,
  IdempotentEventConsumer,
  type EventConsumerEnvelope,
} from "../services/eventing/consumerInbox.js";
import {
  EventingE2eSmokeOrchestrator,
  type EventingE2eSmokeEvidence,
  type EventingSmokePorts,
} from "../services/eventing/e2eSmokeOrchestrator.js";
import { createCanonicalEventEnvelope } from "../services/eventing/envelope.js";
import {
  EventOutboxDispatcher,
  eventOutboxRepository,
} from "../services/eventing/outbox.js";
import {
  PIPELINE_OPERATION_SCOPE,
  PipelineOperationError,
  pipelineOperationsService,
  type PipelineOperator,
} from "../services/pipelineOperations/index.js";

const DEFAULT_SMOKE_TOPIC = "pipeline.operation.requested.v1";
const DEFAULT_EVIDENCE_REL_PATH = ".runtime/eventing-e2e-evidence.json";
const DEFAULT_TIMEOUT_MS = 20_000;

function resolveTimeoutMs(): number {
  const parsed = Number(process.env.EVENTING_SMOKE_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(parsed) || parsed < 2_000) return DEFAULT_TIMEOUT_MS;
  return Math.min(120_000, Math.floor(parsed));
}

function resolveEvidencePath(): string {
  const configured = String(process.env.EVENTING_SMOKE_EVIDENCE_PATH || DEFAULT_EVIDENCE_REL_PATH).trim();
  return path.isAbsolute(configured)
    ? configured
    : path.resolve(process.cwd(), configured);
}

function resolveKafkaTopicName(logicalTopic: string): string {
  const prefix = String(env.KAFKA_TOPIC_PREFIX || "").trim();
  return `${prefix}${logicalTopic}`;
}

function matchesEventId(payload: unknown, expectedEventId: string): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  return String((payload as Record<string, unknown>).eventId || "") === expectedEventId;
}

async function main(): Promise<void> {
  const runKey = `plat010-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  const logicalTopic = String(process.env.EVENTING_SMOKE_TOPIC || DEFAULT_SMOKE_TOPIC).trim() || DEFAULT_SMOKE_TOPIC;
  const kafkaTopic = resolveKafkaTopicName(logicalTopic);
  const consumerGroup = `eventing-smoke-${runKey}`;
  const timeoutMs = resolveTimeoutMs();
  const evidencePath = resolveEvidencePath();

  await connectToDatabase();
  await ensureMongoIndexes();

  const kafkaAdapter = new KafkaEventConsumerAdapter({
    clientId: `${env.KAFKA_CLIENT_ID || "daily-ev-news-agent"}-smoke-${runKey}`,
    requestTimeoutMs: Math.min(timeoutMs, 15_000),
  });
  const inboxAdapter = new MongoEventConsumerInboxAdapter();
  const operationsService = pipelineOperationsService();
  const operator: PipelineOperator = {
    actorId: `eventing-smoke-${runKey}@example.test`,
    clientId: "eventing-smoke-ci",
    tokenId: `smoke-token-${runKey}`,
    scopes: [PIPELINE_OPERATION_SCOPE],
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  };

  await kafkaAdapter.ensureTopic(kafkaTopic, 1, 1);

  const [smokeSource] = await SourceModel.create([
    {
      name: `Eventing Smoke Source ${runKey}`,
      sourceType: SourceType.rss,
      enabled: true,
      priority: 10,
      config: { url: "https://example.test/ev-news-feed.xml" },
    },
  ]);
  const smokeSourceId = String(smokeSource._id);

  let primaryCommandId = "";
  let primaryRunId = "";
  let primaryEventId = "";
  let primaryIdempotencyKey = "";
  let primaryAggregateId = "";
  let primaryCorrelationId = "";
  let primaryDispatchedEnvelope: Record<string, unknown> | null = null;

  const applyPrimaryPipelineEffect = async (
    envelope: EventConsumerEnvelope,
    txSession?: unknown,
  ): Promise<{ effectId: string; result: Record<string, unknown> }> => {
    const payload = envelope.payload as Record<string, unknown>;
    const commandId = String(payload.commandId || envelope.aggregateId);
    const runId = String(payload.runId || primaryRunId);
    const now = new Date();
    const sessionOption = txSession ? { session: txSession as never } : undefined;

    await PipelineRunModel.create(
      [
        {
          _id: runId,
          trigger: RunTrigger.manual,
          status: RunStatus.success,
          startedAt: now,
          finishedAt: now,
          durationMs: 1,
          itemsIngested: 1,
          itemsNormalized: 1,
          duplicatesCount: 0,
          errorsCount: 0,
          selectedCount: 1,
          correlationId: envelope.correlationId,
          summary: {
            smokeRunKey: runKey,
            commandId,
            eventId: envelope.eventId,
            idempotencyKey: envelope.idempotencyKey,
          },
        },
      ],
      sessionOption,
    );

    await PipelineOperationCommandModel.updateOne(
      { commandId },
      { $set: { status: "completed", active: false, failureCode: null } },
      sessionOption,
    );

    await PipelineOperationAuditModel.create(
      [
        {
          auditId: `smoke_effect_audit_${crypto.randomUUID()}`,
          commandId,
          runId,
          correlationId: envelope.correlationId,
          traceId: null,
          actorId: operator.actorId,
          clientId: operator.clientId,
          operation: "trigger",
          decision: "completed",
          reasonCode: "eventing_smoke_effect_applied",
          requestHash: null,
          occurredAt: now,
        },
      ],
      sessionOption,
    );

    return {
      effectId: runId,
      result: { commandId, runId, status: "completed" },
    };
  };

  const countPrimaryEffects = async (): Promise<number> => {
    const [runCount, auditCount] = await Promise.all([
      PipelineRunModel.countDocuments({ _id: primaryRunId }),
      PipelineOperationAuditModel.countDocuments({
        commandId: primaryCommandId,
        decision: "completed",
        reasonCode: "eventing_smoke_effect_applied",
      }),
    ]);
    return Math.max(runCount, auditCount);
  };

  const ports: EventingSmokePorts = {
    async mutateAndEnqueueInvalid() {
      const nonexistentSourceId = crypto.randomBytes(12).toString("hex");
      const invalidKey = `invalid-${runKey}`;
      let rejected = false;
      let errorCode = "";
      try {
        await operationsService.accept(
          operator,
          {
            operation: "trigger",
            sourceIds: [nonexistentSourceId],
            idempotencyKey: invalidKey,
            reason: "PLAT-010 fail-closed invalid source verification",
          },
          "INVALID_CONFIRMATION",
        );
      } catch (error) {
        rejected = true;
        errorCode = error instanceof PipelineOperationError ? error.code : "unexpected_error";
      }
      const [partialCommandCount, partialOutboxCount] = await Promise.all([
        PipelineOperationCommandModel.countDocuments({ idempotencyKey: invalidKey }),
        EventOutboxModel.countDocuments({ idempotencyKey: invalidKey }),
      ]);
      return { rejected, errorCode, partialOutboxCount, partialCommandCount };
    },

    async mutateAndEnqueueValid({ runKey: currentRunKey, topic }) {
      const commandInput = {
        operation: "trigger" as const,
        sourceIds: [smokeSourceId],
        idempotencyKey: `smoke-${currentRunKey}`,
        reason: "PLAT-010 end-to-end eventing smoke verification",
      };
      const prepared = await operationsService.prepareMutation(operator, commandInput);
      const receipt = await operationsService.accept(
        operator,
        commandInput,
        prepared.confirmationPhrase,
      );
      const eventId = `pipeline_operation_${receipt.commandId}`;
      const outboxRow = await eventOutboxRepository.getByEventId(eventId);
      if (!outboxRow) {
        throw new Error(`Expected transactional outbox row '${eventId}' was not created.`);
      }
      primaryCommandId = receipt.commandId;
      primaryRunId = receipt.runId;
      primaryEventId = outboxRow.eventId;
      primaryIdempotencyKey = outboxRow.idempotencyKey;
      primaryAggregateId = outboxRow.aggregateId;
      primaryCorrelationId = outboxRow.correlationId;
      primaryDispatchedEnvelope = {
        eventId: outboxRow.eventId,
        idempotencyKey: outboxRow.idempotencyKey,
        topic: outboxRow.topic,
        key: outboxRow.key,
        aggregateId: outboxRow.aggregateId,
        correlationId: outboxRow.correlationId,
        version: outboxRow.version,
        occurredAt: outboxRow.occurredAt,
        payload: outboxRow.payload,
      };
      return {
        commandId: receipt.commandId,
        runId: receipt.runId,
        eventId: outboxRow.eventId,
        idempotencyKey: outboxRow.idempotencyKey,
        aggregateId: outboxRow.aggregateId,
        correlationId: outboxRow.correlationId,
        topic: outboxRow.topic || topic,
        outboxStatus: outboxRow.status,
      };
    },

    async dispatchOutboxToKafka() {
      const dispatcherConsumerId = `smoke-dispatcher-${runKey}`;
      const dispatcher = new EventOutboxDispatcher(eventOutboxRepository, undefined, {
        enabled: true,
        consumerId: dispatcherConsumerId,
        batchSize: 50,
      });
      const result = await dispatcher.dispatchOnce();
      const [outboxRow, offsetRow, stats] = await Promise.all([
        eventOutboxRepository.getByEventId(primaryEventId),
        EventConsumerOffsetModel.findOne({
          consumerId: dispatcherConsumerId,
          topic: logicalTopic,
        }).lean(),
        eventOutboxRepository.getStats(),
      ]);
      return {
        claimed: result.claimed,
        dispatched: result.dispatched,
        failed: result.failed,
        dead: result.dead,
        provider: result.provider,
        outboxStatus: outboxRow?.status || "missing",
        dispatchRuns: stats.dispatchRuns,
        consumerOffsetRecorded: Boolean(offsetRow && String((offsetRow as any).lastEventId) === primaryEventId),
      };
    },

    async consumeWithCrashAfterEffect({ consumerGroup: group, consumerId, expectedEventId }) {
      const consumer = new IdempotentEventConsumer(inboxAdapter, {
        consumerGroup: group,
        consumerId,
      });
      let crashInjected = false;
      let crashCode = "";
      let offsetBeforeCrash = "";

      try {
        await kafkaAdapter.consumeSingleMessage({
          topic: kafkaTopic,
          groupId: group,
          fromBeginning: true,
          timeoutMs,
          match: (ctx) => matchesEventId(ctx.payload, expectedEventId),
          onMessage: async (ctx) => {
            offsetBeforeCrash = ctx.offset;
            return consumer.consume({
              envelope: ctx.payload,
              partition: ctx.partition,
              offset: ctx.offset,
              applyEffect: applyPrimaryPipelineEffect,
              afterEffectBeforeAck: async () => {
                throw new EventConsumerError(
                  "crash_after_effect_simulated",
                  "Simulated consumer crash after durable MongoDB effect commit and before Kafka offset commit.",
                );
              },
              commitOffset: ctx.commit,
            });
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

      const [committedOffsetBeforeCrash, effectCountAfterCrash] = await Promise.all([
        kafkaAdapter.fetchCommittedOffset({ topic: kafkaTopic, groupId: group }),
        countPrimaryEffects(),
      ]);

      return {
        crashInjected,
        crashCode,
        offsetBeforeCrash,
        committedOffsetBeforeCrash,
        effectCountAfterCrash,
      };
    },

    async consumeAfterCrashRecovery({ consumerGroup: group, consumerId, expectedEventId }) {
      const consumer = new IdempotentEventConsumer(inboxAdapter, {
        consumerGroup: group,
        consumerId,
      });

      const consumed = await kafkaAdapter.consumeSingleMessage({
        topic: kafkaTopic,
        groupId: group,
        fromBeginning: true,
        timeoutMs,
        match: (ctx) => matchesEventId(ctx.payload, expectedEventId),
        onMessage: async (ctx) =>
          consumer.consume({
            envelope: ctx.payload,
            partition: ctx.partition,
            offset: ctx.offset,
            redeliveredAfterCrash: true,
            applyEffect: applyPrimaryPipelineEffect,
            commitOffset: ctx.commit,
          }),
      });

      const [committedOffset, effectCountAfterRecovery] = await Promise.all([
        kafkaAdapter.fetchCommittedOffset({ topic: kafkaTopic, groupId: group }),
        countPrimaryEffects(),
      ]);

      return {
        redeliveredOffset: consumed.offset,
        outcome: consumed.result.status,
        effectApplied: consumed.result.effectApplied,
        committedOffset: committedOffset || "",
        effectCountAfterRecovery,
      };
    },

    async publishAndConsumeDuplicate({ consumerGroup: group, consumerId }) {
      if (!primaryDispatchedEnvelope) {
        throw new Error("Missing primary dispatched envelope for duplicate publish test.");
      }
      await kafkaAdapter.publishRaw({
        topic: kafkaTopic,
        key: primaryAggregateId,
        payload: primaryDispatchedEnvelope,
        headers: {
          eventId: primaryEventId,
          idempotencyKey: primaryIdempotencyKey,
          duplicateInjection: "true",
        },
      });

      const consumer = new IdempotentEventConsumer(inboxAdapter, {
        consumerGroup: group,
        consumerId,
      });
      const consumed = await kafkaAdapter.consumeSingleMessage({
        topic: kafkaTopic,
        groupId: group,
        fromBeginning: true,
        timeoutMs,
        match: (ctx) => matchesEventId(ctx.payload, primaryEventId),
        onMessage: async (ctx) =>
          consumer.consume({
            envelope: ctx.payload,
            partition: ctx.partition,
            offset: ctx.offset,
            applyEffect: applyPrimaryPipelineEffect,
            commitOffset: ctx.commit,
          }),
      });

      const [committedOffset, effectCountAfterDuplicate] = await Promise.all([
        kafkaAdapter.fetchCommittedOffset({ topic: kafkaTopic, groupId: group }),
        countPrimaryEffects(),
      ]);

      return {
        duplicateOffset: consumed.offset,
        outcome: consumed.result.status,
        effectApplied: consumed.result.effectApplied,
        committedOffset: committedOffset || "",
        effectCountAfterDuplicate,
      };
    },

    async verifyDeadLetterAndReplayAudit({ runKey: currentRunKey, topic, consumerGroup: group, consumerId }) {
      const dlqCommandId = `dlq_cmd_${currentRunKey}`;
      const dlqRunId = `dlq_run_${currentRunKey}`;
      const dlqEventId = `dlq_evt_${currentRunKey}`;
      const dlqIdempotencyKey = `dlq_idem_${currentRunKey}`;
      const dlqCorrelationId = `dlq_corr_${currentRunKey}`;
      const dlqEnvelope = createCanonicalEventEnvelope({
        topic,
        key: dlqCommandId,
        aggregateId: dlqCommandId,
        correlationId: dlqCorrelationId,
        eventId: dlqEventId,
        idempotencyKey: dlqIdempotencyKey,
        offset: 1,
        version: 1,
        payload: {
          contractVersion: 1,
          commandId: dlqCommandId,
          operation: "trigger",
          runId: dlqRunId,
          sourceIds: [smokeSourceId],
          replayedFromDeadLetter: true,
        },
      });

      await eventOutboxRepository.enqueue(dlqEnvelope, {
        source: "eventing-smoke-dlq",
        maxAttempts: 1,
      });

      const failingBroker: EventBrokerPublisher = {
        provider: "kafka",
        async connect() {},
        async checkReadiness() {},
        async publish() {
          throw new Error("simulated_broker_outage_for_dlq_proof");
        },
        async close() {},
      };
      const failingDispatcher = new EventOutboxDispatcher(eventOutboxRepository, failingBroker, {
        enabled: true,
        consumerId: `smoke-dlq-fail-${currentRunKey}`,
      });
      await failingDispatcher.dispatchOnce();

      const deadBefore = await EventDeadLetterModel.findOne({ eventId: dlqEventId }).lean();
      const deadLetterStatusBeforeReplay = String((deadBefore as any)?.status || "missing");

      const replayResult = await eventOutboxRepository.replayDeadLetter(dlqEventId, {
        requestedBy: "eventing-smoke-ci",
        reason: "plat_010_replay_audit_verification",
        resetAttempts: true,
      });

      const liveDispatcher = new EventOutboxDispatcher(eventOutboxRepository, undefined, {
        enabled: true,
        consumerId: `smoke-dlq-replay-${currentRunKey}`,
      });
      await liveDispatcher.dispatchOnce();

      const deadAfter = await EventDeadLetterModel.findOne({ eventId: dlqEventId }).lean();
      const deadLetterStatusAfterDispatch = String((deadAfter as any)?.status || "missing");

      const applyDlqEffect = async (
        envelope: EventConsumerEnvelope,
        txSession?: unknown,
      ): Promise<{ effectId: string; result: Record<string, unknown> }> => {
        const now = new Date();
        const sessionOption = txSession ? { session: txSession as never } : undefined;
        await PipelineRunModel.create(
          [
            {
              _id: dlqRunId,
              trigger: RunTrigger.manual,
              status: RunStatus.success,
              startedAt: now,
              finishedAt: now,
              durationMs: 1,
              itemsIngested: 1,
              itemsNormalized: 1,
              duplicatesCount: 0,
              errorsCount: 0,
              selectedCount: 1,
              correlationId: envelope.correlationId,
              summary: { smokeRunKey: currentRunKey, replayedFromDeadLetter: true, eventId: envelope.eventId },
            },
          ],
          sessionOption,
        );
        await PipelineOperationAuditModel.create(
          [
            {
              auditId: `smoke_dlq_audit_${crypto.randomUUID()}`,
              commandId: dlqCommandId,
              runId: dlqRunId,
              correlationId: envelope.correlationId,
              traceId: null,
              actorId: operator.actorId,
              clientId: operator.clientId,
              operation: "trigger",
              decision: "completed",
              reasonCode: "eventing_smoke_dlq_replay_effect_applied",
              requestHash: null,
              occurredAt: now,
            },
          ],
          sessionOption,
        );
        return { effectId: dlqRunId, result: { dlqRunId, replayed: true } };
      };

      const consumer = new IdempotentEventConsumer(inboxAdapter, {
        consumerGroup: group,
        consumerId,
      });

      await kafkaAdapter.consumeSingleMessage({
        topic: kafkaTopic,
        groupId: group,
        fromBeginning: true,
        timeoutMs,
        match: (ctx) => matchesEventId(ctx.payload, dlqEventId),
        onMessage: async (ctx) =>
          consumer.consume({
            envelope: ctx.payload,
            partition: ctx.partition,
            offset: ctx.offset,
            applyEffect: applyDlqEffect,
            commitOffset: ctx.commit,
          }),
      });

      // Publish duplicate of replayed event to prove redelivery safety after replay too.
      await kafkaAdapter.publishRaw({
        topic: kafkaTopic,
        key: dlqCommandId,
        payload: {
          eventId: dlqEnvelope.eventId,
          idempotencyKey: dlqEnvelope.idempotencyKey,
          topic: dlqEnvelope.topic,
          key: dlqEnvelope.key,
          aggregateId: dlqEnvelope.aggregateId,
          correlationId: dlqEnvelope.correlationId,
          version: dlqEnvelope.version,
          occurredAt: dlqEnvelope.occurredAt,
          payload: dlqEnvelope.payload,
        },
      });

      const dupReplay = await kafkaAdapter.consumeSingleMessage({
        topic: kafkaTopic,
        groupId: group,
        fromBeginning: true,
        timeoutMs,
        match: (ctx) => matchesEventId(ctx.payload, dlqEventId),
        onMessage: async (ctx) =>
          consumer.consume({
            envelope: ctx.payload,
            partition: ctx.partition,
            offset: ctx.offset,
            applyEffect: applyDlqEffect,
            commitOffset: ctx.commit,
          }),
      });

      const [dlqRunCount, dlqAuditCount] = await Promise.all([
        PipelineRunModel.countDocuments({ _id: dlqRunId }),
        PipelineOperationAuditModel.countDocuments({
          commandId: dlqCommandId,
          decision: "completed",
          reasonCode: "eventing_smoke_dlq_replay_effect_applied",
        }),
      ]);

      return {
        eventId: dlqEventId,
        idempotencyKey: dlqIdempotencyKey,
        deadLetterStatusBeforeReplay,
        replayOutcome: replayResult.outcome,
        replayAuditId: replayResult.auditId,
        deadLetterStatusAfterDispatch,
        replayedEffectCount: Math.max(dlqRunCount, dlqAuditCount),
        duplicateReplayIgnored: dupReplay.result.status === "deduplicated" && !dupReplay.result.effectApplied,
      };
    },

    async collectAuditEvidence({ consumerGroup: group }) {
      const [consumerAudit, replayAudit, outboxStats] = await Promise.all([
        inboxAdapter.listAudit({ consumerGroup: group, limit: 200 }),
        eventOutboxRepository.listDeadLetterReplayAudit({ limit: 50 }),
        eventOutboxRepository.getStats(),
      ]);
      return {
        consumerAudit,
        replayAudit: replayAudit as unknown as Array<Record<string, unknown>>,
        outboxStats: outboxStats as unknown as Record<string, number>,
      };
    },

    async writeEvidence(evidence: EventingE2eSmokeEvidence) {
      fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
      const relativeOutputPath = path.relative(process.cwd(), evidencePath).split(path.sep).join("/");
      const persisted: EventingE2eSmokeEvidence = {
        ...evidence,
        evidencePath: relativeOutputPath,
      };
      fs.writeFileSync(evidencePath, `${JSON.stringify(persisted, null, 2)}\n`, "utf8");
      return relativeOutputPath;
    },
  };

  try {
    const orchestrator = new EventingE2eSmokeOrchestrator(ports);
    const evidence = await orchestrator.run({
      runKey,
      topic: logicalTopic,
      consumerGroup,
      primaryConsumerId: `smoke-primary-${runKey}`,
      recoveryConsumerId: `smoke-recovery-${runKey}`,
    });
    process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  } finally {
    await closeAllEventBrokerPublishers().catch(() => undefined);
    await disconnectFromDatabase().catch(() => undefined);
  }
}

main().catch((error) => {
  process.stderr.write(`eventing:smoke:e2e failed: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  process.exitCode = 1;
});
