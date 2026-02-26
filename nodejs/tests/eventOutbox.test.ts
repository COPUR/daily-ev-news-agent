import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createCanonicalEventEnvelope } from "../src/services/eventing/envelope.js";
import { type EventBrokerPublisher } from "../src/services/eventing/broker.js";
import { EventOutboxDispatcher, EventOutboxRepository } from "../src/services/eventing/outbox.js";

const tempDirs: string[] = [];

function createRepository() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eventing-outbox-"));
  tempDirs.push(dir);
  return new EventOutboxRepository(path.join(dir, "eventing_engine.json"));
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("event outbox repository (NoSQL)", () => {
  it("enqueues, claims, and marks events as dispatched", async () => {
    const repo = createRepository();
    const envelope = createCanonicalEventEnvelope({
      topic: "pricing.scrape.completed",
      key: "tenant-a",
      payload: { cpoKey: "zes" },
      offset: 1,
      eventIdPrefix: "test_evt_",
    });
    const inserted = await repo.enqueue(envelope, { source: "test" });
    expect(inserted).toBe(true);

    const claimed = await repo.claimBatch({
      consumerId: "test-consumer",
      limit: 10,
      claimTtlMs: 10_000,
    });
    expect(claimed).toHaveLength(1);
    expect(claimed[0].eventId).toBe(envelope.eventId);
    expect(claimed[0].status).toBe("processing");

    const dispatched = await repo.markDispatched(envelope.eventId);
    expect(dispatched?.status).toBe("dispatched");
    expect(dispatched?.dispatchedAt).toBeTruthy();

    const stats = await repo.getStats();
    expect(stats.total).toBe(1);
    expect(stats.dispatched).toBe(1);
  });

  it("deduplicates enqueue by idempotency key within same topic", async () => {
    const repo = createRepository();
    const first = createCanonicalEventEnvelope({
      topic: "pricing.scrape.completed",
      key: "tenant-a",
      payload: { cpoKey: "zes", seq: 1 },
      offset: 1,
      eventId: "evt-1",
      idempotencyKey: "tenant-a:pricing.scrape.completed:zes",
    });
    const second = createCanonicalEventEnvelope({
      topic: "pricing.scrape.completed",
      key: "tenant-a",
      payload: { cpoKey: "zes", seq: 2 },
      offset: 2,
      eventId: "evt-2",
      idempotencyKey: "tenant-a:pricing.scrape.completed:zes",
    });

    const insertedFirst = await repo.enqueue(first, { source: "test" });
    const insertedSecond = await repo.enqueue(second, { source: "test" });
    expect(insertedFirst).toBe(true);
    expect(insertedSecond).toBe(false);

    const stats = await repo.getStats();
    expect(stats.total).toBe(1);
  });

  it("moves failed events to dead when maxAttempts is exceeded", async () => {
    const repo = createRepository();
    const envelope = createCanonicalEventEnvelope({
      topic: "dedup.run.completed",
      key: "run-1",
      payload: { runId: "run-1" },
      offset: 1,
      eventIdPrefix: "test_dead_evt_",
    });
    await repo.enqueue(envelope, {
      source: "test",
      maxAttempts: 1,
    });
    const claimed = await repo.claimBatch({
      consumerId: "test-consumer",
      limit: 5,
    });
    expect(claimed).toHaveLength(1);
    const failed = await repo.markFailed(envelope.eventId, "forced_failure");
    expect(failed?.status).toBe("dead");
    expect(failed?.lastError).toContain("forced_failure");
  });

  it("lists dead-letter events and replays one with audit trail", async () => {
    const repo = createRepository();
    const envelope = createCanonicalEventEnvelope({
      topic: "pricing.aggregation.failed",
      key: "tenant-c",
      payload: { cpoKey: "foo" },
      offset: 1,
      eventIdPrefix: "test_dlq_evt_",
    });
    await repo.enqueue(envelope, { source: "dlq-test", maxAttempts: 1 });
    await repo.claimBatch({ consumerId: "dlq-consumer", limit: 1 });
    const dead = await repo.markFailed(envelope.eventId, "dlq_forced_failure");
    expect(dead?.status).toBe("dead");

    const deadLetters = await repo.listDeadLetters({ status: "dead", limit: 10 });
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0].eventId).toBe(envelope.eventId);
    expect(deadLetters[0].deadCount).toBe(1);

    const replay = await repo.replayDeadLetter(envelope.eventId, {
      requestedBy: "test-suite",
      reason: "manual_replay_validation",
      resetAttempts: true,
    });
    expect(replay.outcome).toBe("requeued");
    expect(replay.previousStatus).toBe("dead");
    expect(replay.nextStatus).toBe("pending");

    const updated = await repo.getByEventId(envelope.eventId);
    expect(updated?.status).toBe("pending");
    expect(updated?.attempts).toBe(0);

    const replayedDeadLetters = await repo.listDeadLetters({ status: "requeued", limit: 10 });
    expect(replayedDeadLetters).toHaveLength(1);
    expect(replayedDeadLetters[0].replayCount).toBe(1);

    const audit = await repo.listDeadLetterReplayAudit({ eventId: envelope.eventId, limit: 10 });
    expect(audit).toHaveLength(1);
    expect(audit[0].outcome).toBe("requeued");
    expect(audit[0].requestedBy).toBe("test-suite");
    expect(audit[0].reason).toBe("manual_replay_validation");
  });

  it("replays dead-letter events in batch and records replay audit entries", async () => {
    const repo = createRepository();
    const first = createCanonicalEventEnvelope({
      topic: "dedup.run.failed",
      key: "run-a",
      payload: { runId: "run-a" },
      offset: 1,
      eventIdPrefix: "test_dlq_batch_evt_",
    });
    const second = createCanonicalEventEnvelope({
      topic: "dedup.run.failed",
      key: "run-b",
      payload: { runId: "run-b" },
      offset: 2,
      eventIdPrefix: "test_dlq_batch_evt_",
    });

    await repo.enqueue(first, { maxAttempts: 1 });
    await repo.enqueue(second, { maxAttempts: 1 });
    await repo.claimBatch({ consumerId: "batch-consumer", limit: 10 });
    await repo.markFailed(first.eventId, "batch_dead_1");
    await repo.markFailed(second.eventId, "batch_dead_2");

    const replayed = await repo.replayDeadLetters({
      limit: 10,
      requestedBy: "batch-replay-test",
      reason: "batch_manual_recovery",
      resetAttempts: true,
    });

    expect(replayed.requested).toBe(2);
    expect(replayed.requeued).toBe(2);
    expect(replayed.skipped).toBe(0);
    expect(replayed.results.every((item) => item.outcome === "requeued")).toBe(true);

    const audit = await repo.listDeadLetterReplayAudit({ limit: 20 });
    expect(audit.length).toBeGreaterThanOrEqual(2);
  });
});

describe("event outbox dispatcher (Kafka/RabbitMQ port)", () => {
  it("publishes claimed events through broker and updates status", async () => {
    const repo = createRepository();
    const published: Array<{
      topic: string;
      key: string;
      payload: unknown;
      headers: Record<string, string> | undefined;
    }> = [];
    let connected = false;
    let closed = false;

    const fakeBroker: EventBrokerPublisher = {
      provider: "kafka",
      connect: async () => {
        connected = true;
      },
      publish: async (message) => {
        published.push({
          topic: message.topic,
          key: message.key,
          payload: message.payload,
          headers: message.headers,
        });
      },
      close: async () => {
        closed = true;
      },
    };

    const envelope = createCanonicalEventEnvelope({
      topic: "newsletter.authorized",
      key: "doc-1",
      payload: { documentId: "doc-1" },
      offset: 1,
      eventIdPrefix: "test_dispatch_evt_",
    });
    await repo.enqueue(envelope, { source: "test-dispatcher" });

    const dispatcher = new EventOutboxDispatcher(repo, fakeBroker, {
      enabled: true,
      consumerId: "dispatcher-test",
      batchSize: 10,
      retryBaseMs: 100,
      retryMaxMs: 1000,
      claimTtlMs: 10_000,
    });

    const result = await dispatcher.dispatchOnce();
    expect(result.skipped).toBe(false);
    expect(result.claimed).toBe(1);
    expect(result.dispatched).toBe(1);
    expect(connected).toBe(true);
    expect(published).toHaveLength(1);
    expect(published[0].topic).toBe("newsletter.authorized");
    expect(published[0].key).toBe("doc-1");
    expect((published[0].payload as Record<string, unknown>).idempotencyKey).toBe(envelope.idempotencyKey);
    expect(published[0].headers?.idempotencyKey).toBe(envelope.idempotencyKey);

    const stored = await repo.getByEventId(envelope.eventId);
    expect(stored?.status).toBe("dispatched");
    const stats = await repo.getStats();
    expect(stats.dispatchRuns).toBe(1);

    await dispatcher.stop();
    expect(closed).toBe(true);
  });

  it("marks dispatch failures as dead when max attempts reached", async () => {
    const repo = createRepository();
    const fakeBroker: EventBrokerPublisher = {
      provider: "rabbitmq",
      connect: async () => undefined,
      publish: async () => {
        throw new Error("broker_write_failed");
      },
      close: async () => undefined,
    };

    const envelope = createCanonicalEventEnvelope({
      topic: "pricing.aggregation.completed",
      key: "tenant-b",
      payload: { cpoKey: "trugo" },
      offset: 1,
      eventIdPrefix: "test_dispatch_fail_evt_",
    });
    await repo.enqueue(envelope, { source: "test-fail", maxAttempts: 1 });

    const dispatcher = new EventOutboxDispatcher(repo, fakeBroker, {
      enabled: true,
      consumerId: "dispatcher-fail-test",
      batchSize: 10,
      retryBaseMs: 100,
      retryMaxMs: 1000,
      claimTtlMs: 10_000,
    });

    const result = await dispatcher.dispatchOnce();
    expect(result.claimed).toBe(1);
    expect(result.dead).toBe(1);
    const stored = await repo.getByEventId(envelope.eventId);
    expect(stored?.status).toBe("dead");
    expect(stored?.lastError).toContain("broker_write_failed");
  });

  it("resolves dead-letter record after replayed event dispatches successfully", async () => {
    const repo = createRepository();
    const fakeBroker: EventBrokerPublisher = {
      provider: "kafka",
      connect: async () => undefined,
      publish: async () => undefined,
      close: async () => undefined,
    };
    const envelope = createCanonicalEventEnvelope({
      topic: "newsletter.post.failed",
      key: "doc-42",
      payload: { documentId: "doc-42" },
      offset: 1,
      eventIdPrefix: "test_dlq_resolve_evt_",
    });
    await repo.enqueue(envelope, { maxAttempts: 1 });
    await repo.claimBatch({ consumerId: "resolve-consumer", limit: 1 });
    await repo.markFailed(envelope.eventId, "force_dead");

    const replayResult = await repo.replayDeadLetter(envelope.eventId, { requestedBy: "resolve-test" });
    expect(replayResult.outcome).toBe("requeued");

    const dispatcher = new EventOutboxDispatcher(repo, fakeBroker, {
      enabled: true,
      consumerId: "dispatcher-resolve-test",
      batchSize: 10,
      retryBaseMs: 100,
      retryMaxMs: 1000,
      claimTtlMs: 10_000,
    });

    const dispatch = await dispatcher.dispatchOnce();
    expect(dispatch.dispatched).toBe(1);

    const deadLetters = await repo.listDeadLetters({ status: "resolved", limit: 10 });
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0].eventId).toBe(envelope.eventId);
  });
});
