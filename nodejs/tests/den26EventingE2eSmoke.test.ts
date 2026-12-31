import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseDocument } from "yaml";
import { mongoDistributionPolicy } from "../src/infrastructure/mongodb/distributionPolicy.js";
import {
  authoritativeMongoModels,
  EventConsumerAuditModel,
  EventConsumerInboxModel,
} from "../src/infrastructure/mongodb/models.js";
import { MongoEventConsumerInboxAdapter } from "../src/infrastructure/mongodb/eventConsumerInboxAdapter.js";
import { KafkaEventConsumerAdapter } from "../src/infrastructure/kafka/kafkaEventConsumer.js";
import {
  EventConsumerError,
  IdempotentEventConsumer,
  InMemoryEventConsumerInbox,
  validateEventConsumerEnvelope,
  type EventConsumerEnvelope,
} from "../src/services/eventing/consumerInbox.js";
import {
  EventingE2eSmokeOrchestrator,
  type EventingSmokePorts,
} from "../src/services/eventing/e2eSmokeOrchestrator.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

function validEnvelope(overrides: Partial<EventConsumerEnvelope> = {}): EventConsumerEnvelope {
  return {
    eventId: "evt-plat010-001",
    idempotencyKey: "idem-plat010-001",
    topic: "pipeline.operation.requested.v1",
    key: "cmd-plat010-001",
    aggregateId: "cmd-plat010-001",
    correlationId: "corr-plat010-001",
    version: 1,
    occurredAt: "2026-12-31T09:00:00.000Z",
    payload: { commandId: "cmd-plat010-001", runId: "run-plat010-001" },
    ...overrides,
  };
}

describe("DEN-26 (PLAT-010): durable consumer inbox and idempotent event consumer", () => {
  it("validates canonical event envelopes and rejects malformed broker payloads fail-closed", () => {
    const parsed = validateEventConsumerEnvelope(validEnvelope());
    expect(parsed.eventId).toBe("evt-plat010-001");
    expect(parsed.version).toBe(1);

    for (const bad of [
      null,
      "not-an-object",
      { ...validEnvelope(), eventId: "   " },
      { ...validEnvelope(), idempotencyKey: "" },
      { ...validEnvelope(), topic: "" },
      { ...validEnvelope(), aggregateId: "" },
      { ...validEnvelope(), correlationId: "" },
      { ...validEnvelope(), version: 0 },
      { ...validEnvelope(), occurredAt: "not-a-date" },
      { ...validEnvelope(), payload: null },
      { ...validEnvelope(), payload: ["array-not-object"] },
    ]) {
      expect(() => validateEventConsumerEnvelope(bad)).toThrowError(EventConsumerError);
    }
  });

  it("rejects empty consumerGroup or consumerId on consumer construction", () => {
    const inbox = new InMemoryEventConsumerInbox();
    expect(() => new IdempotentEventConsumer(inbox, { consumerGroup: "  ", consumerId: "worker-1" }))
      .toThrowError(EventConsumerError);
    expect(() => new IdempotentEventConsumer(inbox, { consumerGroup: "group-1", consumerId: "" }))
      .toThrowError(EventConsumerError);
  });

  it("applies once, ignores duplicate delivery, recovers after crash-before-offset-commit, and records immutable audit", async () => {
    const inbox = new InMemoryEventConsumerInbox();
    let effectApplications = 0;
    let committedOffset: string | null = null;
    const envelope = validEnvelope();

    const primary = new IdempotentEventConsumer(inbox, {
      consumerGroup: "den-eventing-smoke-group",
      consumerId: "consumer-primary",
      now: () => new Date("2026-12-31T09:00:01.000Z"),
    });

    await expect(
      primary.consume({
        envelope,
        partition: 0,
        offset: "0",
        applyEffect: async () => {
          effectApplications += 1;
          return { effectId: "run-plat010-001", result: { applied: true } };
        },
        afterEffectBeforeAck: async () => {
          throw new EventConsumerError("crash_after_effect_simulated", "process crashed before Kafka offset commit");
        },
        commitOffset: async () => {
          committedOffset = "1";
        },
      }),
    ).rejects.toMatchObject({ code: "crash_after_effect_simulated" });

    expect(effectApplications).toBe(1);
    expect(committedOffset).toBeNull();

    const recovery = new IdempotentEventConsumer(inbox, {
      consumerGroup: "den-eventing-smoke-group",
      consumerId: "consumer-recovery",
      now: () => new Date("2026-12-31T09:00:02.000Z"),
    });

    const recovered = await recovery.consume({
      envelope,
      partition: 0,
      offset: "0",
      redeliveredAfterCrash: true,
      applyEffect: async () => {
        effectApplications += 1;
        return { effectId: "run-plat010-001", result: { applied: true } };
      },
      commitOffset: async () => {
        committedOffset = "1";
      },
    });

    expect(recovered).toMatchObject({
      status: "deduplicated",
      effectApplied: false,
      crashRecovered: true,
      effectId: "run-plat010-001",
      duplicateCount: 1,
    });
    expect(effectApplications).toBe(1);
    expect(committedOffset).toBe("1");

    const duplicate = await recovery.consume({
      envelope,
      partition: 0,
      offset: "1",
      applyEffect: async () => {
        effectApplications += 1;
        return { effectId: "run-plat010-001", result: { applied: true } };
      },
      commitOffset: async () => {
        committedOffset = "2";
      },
    });

    expect(duplicate).toMatchObject({
      status: "deduplicated",
      effectApplied: false,
      crashRecovered: false,
      duplicateCount: 2,
    });
    expect(effectApplications).toBe(1);
    expect(committedOffset).toBe("2");

    const audit = await inbox.listAudit({ consumerGroup: "den-eventing-smoke-group" });
    expect(audit.map((item) => item.decision)).toEqual([
      "applied",
      "crash_redelivery_deduplicated",
      "duplicate_ignored",
    ]);
  });

  it("blocks concurrent in-flight claims fail-closed, recovers stale processing leases, and marks failed effects cleanly", async () => {
    const inbox = new InMemoryEventConsumerInbox();
    const envelope = validEnvelope({ eventId: "evt-lease-1", idempotencyKey: "idem-lease-1" });

    await inbox.seedStaleProcessingClaim({
      consumerGroup: "lease-group",
      idempotencyKey: envelope.idempotencyKey,
      eventId: envelope.eventId,
      topic: envelope.topic,
      aggregateId: envelope.aggregateId,
      correlationId: envelope.correlationId,
      claimedBy: "worker-alive",
      claimedAt: "2026-12-31T09:00:00.000Z",
    });

    const liveConsumer = new IdempotentEventConsumer(inbox, {
      consumerGroup: "lease-group",
      consumerId: "worker-2",
      leaseTtlMs: 60_000,
      now: () => new Date("2026-12-31T09:00:10.000Z"),
    });
    await expect(
      liveConsumer.consume({
        envelope,
        applyEffect: async () => ({ effectId: "eff-1", result: {} }),
      }),
    ).rejects.toMatchObject({ code: "inbox_conflict" });

    const staleRecoveryConsumer = new IdempotentEventConsumer(inbox, {
      consumerGroup: "lease-group",
      consumerId: "worker-3",
      leaseTtlMs: 60_000,
      now: () => new Date("2026-12-31T09:05:00.000Z"),
    });
    const recovered = await staleRecoveryConsumer.consume({
      envelope,
      applyEffect: async () => ({ effectId: "eff-recovered", result: { ok: true } }),
    });
    expect(recovered).toMatchObject({
      status: "applied",
      effectApplied: true,
      staleLeaseRecovered: true,
      effectId: "eff-recovered",
    });

    const failingEnvelope = validEnvelope({ eventId: "evt-fail-1", idempotencyKey: "idem-fail-1" });
    await expect(
      staleRecoveryConsumer.consume({
        envelope: failingEnvelope,
        applyEffect: async () => {
          throw new Error("downstream write failure");
        },
      }),
    ).rejects.toMatchObject({ code: "effect_execution_failed" });

    const retryAfterFail = await staleRecoveryConsumer.consume({
      envelope: failingEnvelope,
      applyEffect: async () => ({ effectId: "eff-retry-ok", result: { retried: true } }),
    });
    expect(retryAfterFail).toMatchObject({
      status: "applied",
      effectApplied: true,
      effectId: "eff-retry-ok",
    });
  });
});

describe("DEN-26 (PLAT-010): EventingE2eSmokeOrchestrator", () => {
  function makePorts(overrides: Partial<EventingSmokePorts> = {}): EventingSmokePorts {
    return {
      mutateAndEnqueueInvalid: vi.fn(async () => ({
        rejected: true,
        errorCode: "pipeline_sources_unavailable",
        partialOutboxCount: 0,
        partialCommandCount: 0,
      })),
      mutateAndEnqueueValid: vi.fn(async ({ runKey, topic }) => ({
        commandId: `cmd-${runKey}`,
        runId: `run-${runKey}`,
        eventId: `evt-${runKey}`,
        idempotencyKey: `idem-${runKey}`,
        aggregateId: `cmd-${runKey}`,
        correlationId: `corr-${runKey}`,
        topic,
        outboxStatus: "pending",
      })),
      dispatchOutboxToKafka: vi.fn(async () => ({
        claimed: 1,
        dispatched: 1,
        failed: 0,
        dead: 0,
        provider: "kafka",
        outboxStatus: "dispatched",
        dispatchRuns: 1,
        consumerOffsetRecorded: true,
      })),
      consumeWithCrashAfterEffect: vi.fn(async () => ({
        crashInjected: true,
        crashCode: "crash_after_effect_simulated",
        offsetBeforeCrash: "0",
        committedOffsetBeforeCrash: null,
        effectCountAfterCrash: 1,
      })),
      consumeAfterCrashRecovery: vi.fn(async () => ({
        redeliveredOffset: "0",
        outcome: "deduplicated" as const,
        effectApplied: false,
        committedOffset: "1",
        effectCountAfterRecovery: 1,
      })),
      publishAndConsumeDuplicate: vi.fn(async () => ({
        duplicateOffset: "1",
        outcome: "deduplicated" as const,
        effectApplied: false,
        committedOffset: "2",
        effectCountAfterDuplicate: 1,
      })),
      verifyDeadLetterAndReplayAudit: vi.fn(async ({ runKey }) => ({
        eventId: `evt-dlq-${runKey}`,
        idempotencyKey: `idem-dlq-${runKey}`,
        deadLetterStatusBeforeReplay: "dead",
        replayOutcome: "requeued",
        replayAuditId: `dlq_replay_${runKey}`,
        deadLetterStatusAfterDispatch: "resolved",
        replayedEffectCount: 1,
        duplicateReplayIgnored: true,
      })),
      collectAuditEvidence: vi.fn(async ({ consumerGroup }) => ({
        consumerAudit: [
          {
            auditId: "aud-1",
            consumerGroup,
            consumerId: "primary",
            eventId: "evt-smoke",
            idempotencyKey: "idem-smoke",
            topic: "pipeline.operation.requested.v1",
            aggregateId: "cmd-smoke",
            correlationId: "corr-smoke",
            decision: "applied",
            effectId: "run-smoke",
            partition: 0,
            offset: "0",
            reasonCode: "effect_applied",
            occurredAt: "2026-12-31T09:00:01.000Z",
          },
          {
            auditId: "aud-2",
            consumerGroup,
            consumerId: "recovery",
            eventId: "evt-smoke",
            idempotencyKey: "idem-smoke",
            topic: "pipeline.operation.requested.v1",
            aggregateId: "cmd-smoke",
            correlationId: "corr-smoke",
            decision: "crash_redelivery_deduplicated",
            effectId: "run-smoke",
            partition: 0,
            offset: "0",
            reasonCode: "already_completed",
            occurredAt: "2026-12-31T09:00:02.000Z",
          },
          {
            auditId: "aud-3",
            consumerGroup,
            consumerId: "recovery",
            eventId: "evt-smoke",
            idempotencyKey: "idem-smoke",
            topic: "pipeline.operation.requested.v1",
            aggregateId: "cmd-smoke",
            correlationId: "corr-smoke",
            decision: "duplicate_ignored",
            effectId: "run-smoke",
            partition: 0,
            offset: "1",
            reasonCode: "already_completed",
            occurredAt: "2026-12-31T09:00:03.000Z",
          },
        ],
        replayAudit: [{ id: "dlq_replay_smoke", outcome: "requeued" }],
        outboxStats: { dispatched: 2, dead: 0, deadLetterResolved: 1, deadLetterReplayAudit: 1 },
      })),
      writeEvidence: vi.fn(async () => ".runtime/eventing-e2e-evidence.json"),
      ...overrides,
    };
  }

  it("produces verified SHA-256 evidence when all E2E invariants hold", async () => {
    const ports = makePorts();
    const orchestrator = new EventingE2eSmokeOrchestrator(ports);
    const evidence = await orchestrator.run({
      runKey: "smoke-01",
      topic: "pipeline.operation.requested.v1",
      consumerGroup: "eventing-smoke-group-01",
    });

    expect(evidence.passed).toBe(true);
    expect(evidence.evidencePath).toBe(".runtime/eventing-e2e-evidence.json");
    expect(evidence.evidenceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(evidence.redeliveryAndCrashProof.authoritativeEffectCount).toBe(1);
    expect(evidence.deadLetterReplayProof.replayedEffectCount).toBe(1);
    expect(ports.writeEvidence).toHaveBeenCalledTimes(1);
  });

  it("fails closed when any invariant is violated (duplicate effect, missing crash redelivery, or missing replay audit)", async () => {
    const dupEffectOrchestrator = new EventingE2eSmokeOrchestrator(
      makePorts({
        publishAndConsumeDuplicate: vi.fn(async () => ({
          duplicateOffset: "1",
          outcome: "applied" as const,
          effectApplied: true,
          committedOffset: "2",
          effectCountAfterDuplicate: 2,
        })),
      }),
    );
    await expect(
      dupEffectOrchestrator.run({
        runKey: "smoke-dup-fail",
        topic: "pipeline.operation.requested.v1",
        consumerGroup: "eventing-smoke-fail",
      }),
    ).rejects.toThrow(/authoritative effect count/i);

    const partialWriteOrchestrator = new EventingE2eSmokeOrchestrator(
      makePorts({
        mutateAndEnqueueInvalid: vi.fn(async () => ({
          rejected: true,
          errorCode: "invalid",
          partialOutboxCount: 1,
          partialCommandCount: 0,
        })),
      }),
    );
    await expect(
      partialWriteOrchestrator.run({
        runKey: "smoke-partial-fail",
        topic: "pipeline.operation.requested.v1",
        consumerGroup: "eventing-smoke-fail",
      }),
    ).rejects.toThrow(/partial state/i);

    const missingReplayAuditOrchestrator = new EventingE2eSmokeOrchestrator(
      makePorts({
        collectAuditEvidence: vi.fn(async () => ({
          consumerAudit: [],
          replayAudit: [],
          outboxStats: {},
        })),
      }),
    );
    await expect(
      missingReplayAuditOrchestrator.run({
        runKey: "smoke-audit-fail",
        topic: "pipeline.operation.requested.v1",
        consumerGroup: "eventing-smoke-fail",
      }),
    ).rejects.toThrow(/audit/i);
  });
});

describe("DEN-26 (PLAT-010): MongoEventConsumerInboxAdapter and KafkaEventConsumerAdapter", () => {
  it("registers event_consumer_inbox and event_consumer_audit in authoritative MongoDB models and distribution policy", () => {
    const modelNames = authoritativeMongoModels.map((model) => model.collection.name);
    expect(modelNames).toContain("event_consumer_inbox");
    expect(modelNames).toContain("event_consumer_audit");
    expect(EventConsumerInboxModel.collection.name).toBe("event_consumer_inbox");
    expect(EventConsumerAuditModel.collection.name).toBe("event_consumer_audit");

    const classified = mongoDistributionPolicy.groups.flatMap((group) => group.collections);
    expect(classified).toContain("event_consumer_inbox");
    expect(classified).toContain("event_consumer_audit");
  });

  it("handles atomic claim, duplicate-key race, stale-lease takeover, transactional completion, duplicate recording, and failure rollback in MongoEventConsumerInboxAdapter", async () => {
    const records = new Map<string, Record<string, any>>();
    const audits: Array<Record<string, any>> = [];
    const keyOf = (consumerGroup: string, idempotencyKey: string) => `${consumerGroup}::${idempotencyKey}`;

    const inboxModel = {
      create: vi.fn(async (docs: Array<Record<string, any>>) => {
        const doc = docs[0];
        const k = keyOf(doc.consumerGroup, doc.idempotencyKey);
        if (records.has(k)) {
          const err: any = new Error("E11000 duplicate key");
          err.code = 11000;
          throw err;
        }
        records.set(k, { ...doc });
        return [doc];
      }),
      findOne: vi.fn((filter: Record<string, any>) => ({
        session: () => ({ lean: async () => records.get(keyOf(filter.consumerGroup, filter.idempotencyKey)) ?? null }),
        lean: async () => records.get(keyOf(filter.consumerGroup, filter.idempotencyKey)) ?? null,
      })),
      findOneAndUpdate: vi.fn((filter: Record<string, any>, update: Record<string, any>) => ({
        session: () => ({
          lean: async () => {
            const k = keyOf(filter.consumerGroup, filter.idempotencyKey);
            const current = records.get(k);
            if (!current) return null;
            if (filter.claimId && current.claimId !== filter.claimId) return null;
            if (filter.status && typeof filter.status === "string" && current.status !== filter.status) return null;
            if (filter.$or) {
              const matchesFailed = current.status === "failed";
              const cutoff = filter.$or.find((clause: any) => clause.claimedAt)?.claimedAt?.$lte;
              const matchesStale = current.status === "processing" && cutoff && new Date(current.claimedAt) <= cutoff;
              if (!matchesFailed && !matchesStale) return null;
            }
            const next = { ...current, ...(update.$set || {}) };
            if (update.$inc) {
              for (const [field, delta] of Object.entries(update.$inc)) {
                next[field] = Number(next[field] || 0) + Number(delta);
              }
            }
            records.set(k, next);
            return next;
          },
        }),
        lean: async () => {
          const k = keyOf(filter.consumerGroup, filter.idempotencyKey);
          const current = records.get(k);
          if (!current) return null;
          const next = { ...current, ...(update.$set || {}) };
          if (update.$inc) {
            for (const [field, delta] of Object.entries(update.$inc)) {
              next[field] = Number(next[field] || 0) + Number(delta);
            }
          }
          records.set(k, next);
          return next;
        },
      })),
    };

    const auditModel = {
      create: vi.fn(async (docs: Array<Record<string, any>>) => {
        audits.push(...docs);
        return docs;
      }),
      find: vi.fn((filter: Record<string, any>) => ({
        sort: () => ({
          limit: (maxRows: number) => ({
            lean: async () => audits
              .filter((row) =>
                (!filter.consumerGroup || row.consumerGroup === filter.consumerGroup)
                && (!filter.idempotencyKey || row.idempotencyKey === filter.idempotencyKey)
                && (!filter.correlationId || row.correlationId === filter.correlationId),
              )
              .slice(0, maxRows),
          }),
        }),
      })),
    };

    const adapter = new MongoEventConsumerInboxAdapter({
      inboxModel: inboxModel as never,
      auditModel: auditModel as never,
      runInTransaction: async (work) => work({} as never),
    });

    const firstClaim = await adapter.claim({
      consumerGroup: "grp-mongo",
      consumerId: "worker-a",
      eventId: "evt-m1",
      idempotencyKey: "idem-m1",
      topic: "pipeline.operation.requested.v1",
      aggregateId: "cmd-m1",
      correlationId: "corr-m1",
      leaseTtlMs: 30_000,
      nowIso: "2026-12-31T09:00:00.000Z",
    });
    expect(firstClaim.status).toBe("claimed");

    // Live concurrent claim -> in_flight
    const conflict = await adapter.claim({
      consumerGroup: "grp-mongo",
      consumerId: "worker-b",
      eventId: "evt-m1",
      idempotencyKey: "idem-m1",
      topic: "pipeline.operation.requested.v1",
      aggregateId: "cmd-m1",
      correlationId: "corr-m1",
      leaseTtlMs: 30_000,
      nowIso: "2026-12-31T09:00:05.000Z",
    });
    expect(conflict.status).toBe("in_flight");

    // Stale claim takeover after lease expiry
    const reclaimed = await adapter.claim({
      consumerGroup: "grp-mongo",
      consumerId: "worker-c",
      eventId: "evt-m1",
      idempotencyKey: "idem-m1",
      topic: "pipeline.operation.requested.v1",
      aggregateId: "cmd-m1",
      correlationId: "corr-m1",
      leaseTtlMs: 30_000,
      nowIso: "2026-12-31T09:02:00.000Z",
    });
    expect(reclaimed.status).toBe("claimed");
    if (reclaimed.status === "claimed") {
      expect(reclaimed.recoveredFromStaleLease).toBe(true);
      const completed = await adapter.commitEffectAndComplete({
        consumerGroup: "grp-mongo",
        consumerId: "worker-c",
        claimId: reclaimed.claimId,
        eventId: "evt-m1",
        idempotencyKey: "idem-m1",
        topic: "pipeline.operation.requested.v1",
        aggregateId: "cmd-m1",
        correlationId: "corr-m1",
        partition: 0,
        offset: "0",
        recoveredFromStaleLease: true,
        completedAt: "2026-12-31T09:02:01.000Z",
        applyEffect: async () => ({ effectId: "eff-m1", result: { saved: true } }),
      });
      expect(completed.effectId).toBe("eff-m1");
    }

    // Subsequent claim returns already_completed
    const afterComplete = await adapter.claim({
      consumerGroup: "grp-mongo",
      consumerId: "worker-d",
      eventId: "evt-m1",
      idempotencyKey: "idem-m1",
      topic: "pipeline.operation.requested.v1",
      aggregateId: "cmd-m1",
      correlationId: "corr-m1",
      leaseTtlMs: 30_000,
      nowIso: "2026-12-31T09:02:02.000Z",
    });
    expect(afterComplete.status).toBe("already_completed");

    const dupAudit = await adapter.recordDuplicate({
      consumerGroup: "grp-mongo",
      consumerId: "worker-d",
      eventId: "evt-m1",
      idempotencyKey: "idem-m1",
      topic: "pipeline.operation.requested.v1",
      aggregateId: "cmd-m1",
      correlationId: "corr-m1",
      partition: 0,
      offset: "1",
      decision: "duplicate_ignored",
      reasonCode: "already_completed",
      occurredAt: "2026-12-31T09:02:03.000Z",
    });
    expect(dupAudit.duplicateCount).toBe(1);

    const listed = await adapter.listAudit({ consumerGroup: "grp-mongo" });
    expect(listed.map((row) => row.decision)).toEqual(["stale_lease_recovered", "duplicate_ignored"]);

    const filtered = await adapter.listAudit({
      consumerGroup: "grp-mongo",
      idempotencyKey: "idem-m1",
      correlationId: "corr-m1",
      limit: 1,
    });
    expect(filtered).toHaveLength(1);

    // Non-duplicate-key DB error propagates cleanly
    inboxModel.create.mockRejectedValueOnce(new Error("transient_write_failure"));
    await expect(
      adapter.claim({
        consumerGroup: "grp-mongo",
        consumerId: "worker-err",
        eventId: "evt-err",
        idempotencyKey: "idem-err",
        topic: "pipeline.operation.requested.v1",
        aggregateId: "cmd-err",
        correlationId: "corr-err",
        leaseTtlMs: 30_000,
        nowIso: "2026-12-31T09:03:00.000Z",
      }),
    ).rejects.toThrow("transient_write_failure");

    // Failed claim -> markFailed -> retry claim succeeds
    const failClaim = await adapter.claim({
      consumerGroup: "grp-mongo",
      consumerId: "worker-fail",
      eventId: "evt-m2",
      idempotencyKey: "idem-m2",
      topic: "pipeline.operation.requested.v1",
      aggregateId: "cmd-m2",
      correlationId: "corr-m2",
      leaseTtlMs: 30_000,
      nowIso: "2026-12-31T09:03:01.000Z",
    });
    expect(failClaim.status).toBe("claimed");
    if (failClaim.status === "claimed") {
      const failAudit = await adapter.markFailed({
        consumerGroup: "grp-mongo",
        consumerId: "worker-fail",
        claimId: failClaim.claimId,
        eventId: "evt-m2",
        idempotencyKey: "idem-m2",
        topic: "pipeline.operation.requested.v1",
        aggregateId: "cmd-m2",
        correlationId: "corr-m2",
        partition: 0,
        offset: "2",
        errorCode: "effect_execution_failed",
        errorMessage: "simulated db error",
        failedAt: "2026-12-31T09:03:02.000Z",
      });
      expect(failAudit.auditId).toContain("consumer_audit_");

      // Stale/wrong claimId rejected fail-closed during commitEffectAndComplete
      await expect(
        adapter.commitEffectAndComplete({
          consumerGroup: "grp-mongo",
          consumerId: "worker-fail",
          claimId: "wrong-claim-id",
          eventId: "evt-m2",
          idempotencyKey: "idem-m2",
          topic: "pipeline.operation.requested.v1",
          aggregateId: "cmd-m2",
          correlationId: "corr-m2",
          partition: 0,
          offset: "2",
          recoveredFromStaleLease: false,
          completedAt: "2026-12-31T09:03:03.000Z",
          applyEffect: async () => ({ effectId: "should-not-commit", result: {} }),
        }),
      ).rejects.toMatchObject({ code: "inbox_conflict" });
    }

    const retriedAfterFail = await adapter.claim({
      consumerGroup: "grp-mongo",
      consumerId: "worker-retry",
      eventId: "evt-m2",
      idempotencyKey: "idem-m2",
      topic: "pipeline.operation.requested.v1",
      aggregateId: "cmd-m2",
      correlationId: "corr-m2",
      leaseTtlMs: 30_000,
      nowIso: "2026-12-31T09:03:04.000Z",
    });
    expect(retriedAfterFail.status).toBe("claimed");
    if (retriedAfterFail.status === "claimed") {
      expect(retriedAfterFail.recoveredFromStaleLease).toBe(false);
    }
  });

  it("provisions topics, consumes with manual offset commits, preserves uncommitted offsets on crash, and reads group offsets in KafkaEventConsumerAdapter", async () => {
    let committedOffset: string | null = null;
    const topicsCreated: string[] = [];
    const sentMessages: Array<{ topic: string; value: string }> = [];

    const fakeAdmin = {
      connect: vi.fn(async () => undefined),
      createTopics: vi.fn(async ({ topics }: { topics: Array<{ topic: string }> }) => {
        topicsCreated.push(...topics.map((t) => t.topic));
        return true;
      }),
      fetchOffsets: vi.fn(async () => [{ partition: 0, offset: committedOffset ?? "-1" }]),
      disconnect: vi.fn(async () => undefined),
    };
    const fakeProducer = {
      connect: vi.fn(async () => undefined),
      send: vi.fn(async ({ topic, messages }: { topic: string; messages: Array<{ value: string }> }) => {
        for (const msg of messages) sentMessages.push({ topic, value: msg.value });
        return [{ baseOffset: String(sentMessages.length - 1) }];
      }),
      disconnect: vi.fn(async () => undefined),
    };
    const fakeConsumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      commitOffsets: vi.fn(async (offsets: Array<{ offset: string }>) => {
        committedOffset = offsets[0]?.offset ?? committedOffset;
      }),
      run: vi.fn(async ({ eachMessage }: { eachMessage: (ctx: any) => Promise<void> }) => {
        const startIndex = committedOffset ? Number(committedOffset) : 0;
        const msg = sentMessages[startIndex];
        if (!msg) return;
        await eachMessage({
          topic: msg.topic,
          partition: 0,
          message: {
            offset: String(startIndex),
            key: Buffer.from("k-1"),
            value: Buffer.from(msg.value),
            headers: {},
          },
        });
      }),
      stop: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
    };

    const Kafka = vi.fn(function Kafka() {
      return {
        admin: () => fakeAdmin,
        producer: () => fakeProducer,
        consumer: () => fakeConsumer,
      };
    });

    const adapter = new KafkaEventConsumerAdapter({
      brokers: ["kafka-test.internal:9092"],
      clientId: "den-26-unit",
      moduleLoader: async () => ({ Kafka }),
    });

    await adapter.ensureTopic("pipeline.operation.requested.v1");
    expect(topicsCreated).toEqual(["pipeline.operation.requested.v1"]);

    const publishedOffset = await adapter.publishRaw({
      topic: "pipeline.operation.requested.v1",
      key: "cmd-1",
      payload: validEnvelope(),
    });
    expect(publishedOffset).toBe("0");

    // Simulated crash prevents commitOffsets
    await expect(
      adapter.consumeSingleMessage({
        topic: "pipeline.operation.requested.v1",
        groupId: "grp-1",
        timeoutMs: 2_000,
        onMessage: async () => {
          throw new EventConsumerError("crash_after_effect_simulated", "crash before commit");
        },
      }),
    ).rejects.toMatchObject({ code: "crash_after_effect_simulated" });
    expect(await adapter.fetchCommittedOffset({ topic: "pipeline.operation.requested.v1", groupId: "grp-1" })).toBeNull();

    // Recovery consumes offset 0 and commits offset 1
    const consumed = await adapter.consumeSingleMessage({
      topic: "pipeline.operation.requested.v1",
      groupId: "grp-1",
      timeoutMs: 2_000,
      onMessage: async ({ offset, commit }) => {
        await commit();
        return { seenOffset: offset };
      },
    });
    expect(consumed.offset).toBe("0");
    expect(await adapter.fetchCommittedOffset({ topic: "pipeline.operation.requested.v1", groupId: "grp-1" })).toBe("1");

    // Test match predicate skipping stale message, Buffer headers, non-JSON fallback, and nested fetchOffsets shape
    sentMessages.push(
      { topic: "pipeline.operation.requested.v1", value: "plain-non-json-message" },
      { topic: "pipeline.operation.requested.v1", value: JSON.stringify(validEnvelope({ eventId: "evt-target-2" })) },
    );
    fakeConsumer.run.mockImplementationOnce(async ({ eachMessage }: { eachMessage: (ctx: any) => Promise<void> }) => {
      await eachMessage({
        topic: "pipeline.operation.requested.v1",
        partition: 0,
        message: {
          offset: "1",
          key: Buffer.from("k-stale"),
          value: Buffer.from(sentMessages[1].value),
          headers: { source: Buffer.from("stale"), empty: null },
        },
      });
      await eachMessage({
        topic: "pipeline.operation.requested.v1",
        partition: 0,
        message: {
          offset: "2",
          key: Buffer.from("k-target"),
          value: Buffer.from(sentMessages[2].value),
          headers: { source: Buffer.from("live"), version: "1" },
        },
      });
    });
    const matched = await adapter.consumeSingleMessage({
      topic: "pipeline.operation.requested.v1",
      groupId: "grp-1",
      timeoutMs: 2_000,
      match: (ctx) => typeof ctx.payload === "object" && ctx.payload !== null && (ctx.payload as any).eventId === "evt-target-2",
      onMessage: async ({ offset, headers, commit }) => {
        await commit();
        return { offset, headers };
      },
    });
    expect(matched.offset).toBe("2");
    expect(matched.result.headers).toEqual({ source: "live", version: "1" });

    fakeAdmin.fetchOffsets.mockResolvedValueOnce([{ topic: "pipeline.operation.requested.v1", partitions: [{ partition: 0, offset: "3" }] }]);
    expect(await adapter.fetchCommittedOffset({ topic: "pipeline.operation.requested.v1", groupId: "grp-1" })).toBe("3");

    fakeAdmin.fetchOffsets.mockResolvedValueOnce([]);
    expect(await adapter.fetchCommittedOffset({ topic: "pipeline.operation.requested.v1", groupId: "grp-1" })).toBeNull();

    // Validation and error paths
    expect(() => new KafkaEventConsumerAdapter({ brokers: [] })).toThrow(/KAFKA_BROKERS_CSV/i);
    await expect(adapter.ensureTopic("  ")).rejects.toThrow(/topic is required/i);
    await expect(adapter.publishRaw({ topic: "", key: "k", payload: {} })).rejects.toThrow(/topic is required/i);
    await expect(
      adapter.consumeSingleMessage({ topic: "", groupId: "grp-1", onMessage: async () => "x" }),
    ).rejects.toThrow(/topic and groupId are required/i);

    const brokenLoaderAdapter = new KafkaEventConsumerAdapter({
      brokers: ["kafka-test.internal:9092"],
      moduleLoader: async () => ({}),
    });
    await expect(brokenLoaderAdapter.ensureTopic("t")).rejects.toThrow(/KafkaJS module is unavailable/i);

    fakeConsumer.run.mockRejectedValueOnce(new Error("broker_disconnected"));
    await expect(
      adapter.consumeSingleMessage({
        topic: "pipeline.operation.requested.v1",
        groupId: "grp-1",
        timeoutMs: 2_000,
        onMessage: async () => "unused",
      }),
    ).rejects.toThrow("broker_disconnected");

    fakeConsumer.run.mockImplementationOnce(async () => undefined);
    await expect(
      adapter.consumeSingleMessage({
        topic: "pipeline.operation.requested.v1",
        groupId: "grp-1",
        timeoutMs: 1_000,
        onMessage: async () => "unused",
      }),
    ).rejects.toThrow(/Timed out waiting for Kafka message/i);
  });
});

describe("DEN-26 (PLAT-010): CI workflow contract and branch naming policy", () => {
  it("extends ci.yml eventing-smoke job to run eventing:smoke:e2e and upload replay/audit evidence", () => {
    const raw = fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
    const doc = parseDocument(raw).toJS() as {
      jobs?: Record<string, { steps?: Array<{ name?: string; run?: string; with?: Record<string, unknown> }> }>;
    };
    const steps = doc.jobs?.["eventing-smoke"]?.steps ?? [];
    const e2eStep = steps.find(
      (step) => typeof step.run === "string" && step.run.includes("npm run eventing:smoke:e2e"),
    );
    expect(e2eStep, "ci.yml eventing-smoke job must run npm run eventing:smoke:e2e").toBeDefined();

    const uploadStep = steps.find((step) => step.name === "Upload eventing artifacts");
    expect(String(uploadStep?.with?.path ?? "")).toContain("nodejs/.runtime/eventing-e2e-evidence.json");

    const pkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "nodejs", "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["eventing:smoke:e2e"]).toContain("runEventingE2eSmoke.ts");
  });

  it("accepts feat/ branches in check_branch_naming.mjs while still rejecting malformed branch names", () => {
    const script = path.join(REPO_ROOT, "scripts", "check_branch_naming.mjs");
    const accepted = spawnSync("node", [script, "feat/den_26-backlog"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(accepted.status, accepted.stderr || accepted.stdout).toBe(0);

    const rejected = spawnSync("node", [script, "invalidprefix/DEN-26"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(rejected.status).toBe(1);
  });
});
