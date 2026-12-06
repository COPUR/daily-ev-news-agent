import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const MOCKED_MODULES = [
  "../src/infrastructure/mongodb/connection.js",
  "../src/infrastructure/mongodb/models.js",
  "../src/services/eventing/broker.js",
  "../src/utils/logger.js",
] as const;

let envSnapshot: NodeJS.ProcessEnv = {};
const tempDirs: string[] = [];

beforeAll(() => {
  envSnapshot = { ...process.env };
});

function restoreEnvSnapshot() {
  for (const key of Object.keys(process.env)) {
    if (!(key in envSnapshot)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(envSnapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  for (const mod of MOCKED_MODULES) {
    vi.doUnmock(mod);
  }
  vi.resetModules();
  restoreEnvSnapshot();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  for (const mod of MOCKED_MODULES) {
    vi.doUnmock(mod);
  }
  vi.resetModules();
  restoreEnvSnapshot();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempEnvPath(initialContent?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daily-ev-admin-cov-"));
  tempDirs.push(dir);
  const file = path.join(dir, "runtime.env");
  if (initialContent !== undefined) {
    fs.writeFileSync(file, initialContent, "utf-8");
  }
  return file;
}

describe("eventing outbox repository and dispatcher coverage", () => {
  async function loadOutboxHarness(options?: {
    outboxEnabled?: string;
    dispatcherEnabled?: string;
    routingMode?: string;
    brokerProvider?: string;
  }) {
    vi.resetModules();
    process.env.SKIP_DOTENV_LOAD = "true";
    process.env.EVENT_OUTBOX_ENABLED = options?.outboxEnabled ?? "true";
    process.env.EVENT_OUTBOX_DISPATCHER_ENABLED = options?.dispatcherEnabled ?? "true";
    process.env.EVENT_BROKER_ROUTING_MODE = options?.routingMode ?? "fixed";
    process.env.EVENT_BROKER_PROVIDER = options?.brokerProvider ?? "kafka";
    process.env.EVENT_GUARDRAIL_MONGODB_ONLY = "true";

    const fakeSession = { id: "mongo-session-1" };
    const withMongoTransaction = vi.fn(async (fn: (session: unknown) => Promise<unknown>) => fn(fakeSession));

    const outboxCreate = vi.fn(async () => ({}));
    const outboxUpdateMany = vi.fn(async () => ({ modifiedCount: 0 }));
    const outboxFindOneAndUpdateLean = vi.fn(async () => null);
    const outboxFindOneLean = vi.fn(async () => null);
    const outboxUpdateOne = vi.fn(async () => ({ modifiedCount: 1 }));
    const outboxAggregate = vi.fn(async () => []);
    const outboxCountDocuments = vi.fn(async () => 0);
    const outboxDeleteMany = vi.fn(async () => ({ deletedCount: 0 }));

    const EventOutboxModel = {
      create: outboxCreate,
      updateMany: outboxUpdateMany,
      findOneAndUpdate: vi.fn(() => ({ lean: outboxFindOneAndUpdateLean })),
      findOne: vi.fn(() => ({
        lean: outboxFindOneLean,
        session: vi.fn(() => ({ lean: outboxFindOneLean })),
      })),
      updateOne: outboxUpdateOne,
      aggregate: outboxAggregate,
      countDocuments: outboxCountDocuments,
      deleteMany: outboxDeleteMany,
    };

    const dlqUpdateOne = vi.fn(async () => ({ modifiedCount: 1 }));
    const dlqAggregate = vi.fn(async () => []);
    const dlqDeleteMany = vi.fn(async () => ({ deletedCount: 0 }));
    const EventDeadLetterModel = {
      updateOne: dlqUpdateOne,
      aggregate: dlqAggregate,
      deleteMany: dlqDeleteMany,
    };

    const offsetUpdateOne = vi.fn(async () => ({ modifiedCount: 1 }));
    const EventConsumerOffsetModel = { updateOne: offsetUpdateOne };

    const dispatchRunCreate = vi.fn(async () => ({}));
    const dispatchRunEstimatedCount = vi.fn(async () => 0);
    const EventDispatchRunModel = {
      create: dispatchRunCreate,
      estimatedDocumentCount: dispatchRunEstimatedCount,
    };

    const auditFindLean = vi.fn(async () => []);
    const auditLimit = vi.fn(() => ({ lean: auditFindLean }));
    const auditSort = vi.fn(() => ({ limit: auditLimit }));
    const auditCreate = vi.fn(async () => []);
    const auditEstimatedCount = vi.fn(async () => 0);
    const auditDeleteMany = vi.fn(async () => ({ deletedCount: 0 }));
    const EventReplayAuditModel = {
      find: vi.fn(() => ({ sort: auditSort })),
      create: auditCreate,
      estimatedDocumentCount: auditEstimatedCount,
      deleteMany: auditDeleteMany,
    };

    const kafkaPublisher = {
      provider: "kafka" as const,
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(async () => undefined),
      publish: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const rabbitPublisher = {
      provider: "rabbitmq" as const,
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(async () => undefined),
      publish: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };

    const assertEventingGuardrails = vi.fn();
    const closeAllEventBrokerPublishers = vi.fn(async () => undefined);
    const getRequiredEventBrokerPublishers = vi.fn(() => [kafkaPublisher]);
    const getEventBrokerPublisherForTopic = vi.fn((topic: string) => ({
      decision: {
        topic,
        selectedProvider: topic.includes("rabbit") ? ("rabbitmq" as const) : ("kafka" as const),
        recommendedProvider: null,
        reason: "policy",
        warning: null,
      },
      publisher: topic.includes("rabbit") ? rabbitPublisher : kafkaPublisher,
    }));

    const loggerError = vi.fn();
    const loggerWarn = vi.fn();
    const loggerInfo = vi.fn();

    vi.doMock("../src/infrastructure/mongodb/connection.js", () => ({
      withMongoTransaction,
    }));
    vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
      EventConsumerOffsetModel,
      EventDeadLetterModel,
      EventDispatchRunModel,
      EventOutboxModel,
      EventReplayAuditModel,
    }));
    vi.doMock("../src/services/eventing/broker.js", () => ({
      assertEventingGuardrails,
      closeAllEventBrokerPublishers,
      getEventBrokerPublisherForTopic,
      getRequiredEventBrokerPublishers,
    }));
    vi.doMock("../src/utils/logger.js", () => ({
      logger: { error: loggerError, warn: loggerWarn, info: loggerInfo, debug: vi.fn() },
    }));

    const mod = await import("../src/services/eventing/outbox.js");
    return {
      mod,
      fakeSession,
      outboxCreate,
      outboxUpdateMany,
      outboxFindOneAndUpdateLean,
      outboxFindOneLean,
      outboxUpdateOne,
      outboxAggregate,
      outboxCountDocuments,
      outboxDeleteMany,
      dlqUpdateOne,
      dlqAggregate,
      dlqDeleteMany,
      offsetUpdateOne,
      dispatchRunCreate,
      dispatchRunEstimatedCount,
      auditFindLean,
      auditCreate,
      auditEstimatedCount,
      auditDeleteMany,
      kafkaPublisher,
      rabbitPublisher,
      closeAllEventBrokerPublishers,
      getEventBrokerPublisherForTopic,
      loggerError,
    };
  }

  function makeRow(overrides?: Record<string, unknown>) {
    const now = new Date("2026-03-01T12:00:00.000Z");
    return {
      eventId: "evt-1",
      idempotencyKey: "idem-1",
      topic: "news.created",
      key: "k-1",
      aggregateId: "agg-1",
      correlationId: "corr-1",
      version: 1,
      payload: { ok: true },
      offset: 10,
      occurredAt: now,
      publishedAt: now,
      source: "unit-test",
      attempts: 1,
      maxAttempts: 3,
      status: "processing",
      nextAttemptAt: now,
      claimedBy: "worker-1",
      claimedAt: now,
      dispatchedAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  }

  it("covers EventOutboxRepository enqueue, claimBatch, getByEventId, markDispatched, markFailed, and deleteByEventIdPrefix", async () => {
    const h = await loadOutboxHarness();
    const repo = new h.mod.EventOutboxRepository();

    expect(repo.getStoragePath()).toBe("mongodb:event_outbox");

    const envelope = {
      eventId: "evt-100",
      id: "evt-100",
      idempotencyKey: "idem-100",
      topic: "news.created",
      key: "k-1",
      aggregateId: "agg-1",
      correlationId: "corr-1",
      version: 2,
      payload: { count: 1 },
      offset: 5,
      occurredAt: "2026-03-01T10:00:00.000Z",
      publishedAt: "2026-03-01T10:00:00.000Z",
    };

    expect(await repo.enqueue(envelope, { source: "api", maxAttempts: 5 })).toBe(true);
    expect(h.outboxCreate).toHaveBeenCalledTimes(1);

    // Duplicate key returns false
    h.outboxCreate.mockRejectedValueOnce({ code: 11000 });
    expect(await repo.enqueue(envelope)).toBe(false);

    // Other errors propagate
    h.outboxCreate.mockRejectedValueOnce(new Error("db write failed"));
    await expect(repo.enqueue(envelope)).rejects.toThrow("db write failed");

    // claimBatch requeues stale claims and maps returned rows until null
    h.outboxFindOneAndUpdateLean
      .mockResolvedValueOnce(makeRow({ eventId: "evt-1", source: null, claimedAt: null, lastError: "prev" }))
      .mockResolvedValueOnce(null);
    const claimed = await repo.claimBatch({ consumerId: "worker-a", limit: 3, claimTtlMs: 5000 });
    expect(h.outboxUpdateMany).toHaveBeenCalledTimes(1);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ eventId: "evt-1", source: null, claimedAt: null, lastError: "prev" });

    // getByEventId found vs not found
    h.outboxFindOneLean.mockResolvedValueOnce(makeRow({ eventId: "evt-2" }));
    expect(await repo.getByEventId("evt-2")).toMatchObject({ eventId: "evt-2" });
    h.outboxFindOneLean.mockResolvedValueOnce(null);
    expect(await repo.getByEventId("missing")).toBeNull();

    // markDispatched not found vs found
    h.outboxFindOneAndUpdateLean.mockResolvedValueOnce(null);
    expect(await repo.markDispatched("evt-missing")).toBeNull();
    expect(h.dlqUpdateOne).not.toHaveBeenCalled();

    h.outboxFindOneAndUpdateLean.mockResolvedValueOnce(
      makeRow({ eventId: "evt-1", status: "dispatched", dispatchedAt: new Date("2026-03-01T12:05:00.000Z") }),
    );
    const dispatched = await repo.markDispatched("evt-1");
    expect(dispatched?.status).toBe("dispatched");
    expect(h.dlqUpdateOne).toHaveBeenCalledWith(
      { eventId: "evt-1" },
      { $set: { status: "resolved" } },
      { session: h.fakeSession },
    );

    // markFailed: missing, retryable failure, dead-letter transition, and race null
    h.outboxFindOneLean.mockResolvedValueOnce(null);
    expect(await repo.markFailed("evt-x", "boom")).toBeNull();

    h.outboxFindOneLean.mockResolvedValueOnce(makeRow({ attempts: 1, maxAttempts: 3 }));
    h.outboxFindOneAndUpdateLean.mockResolvedValueOnce(makeRow({ status: "failed", lastError: "timeout" }));
    const failedOnce = await repo.markFailed("evt-1", new Error("timeout"), { retryDelayMs: 500 });
    expect(failedOnce?.status).toBe("failed");
    expect(h.dlqUpdateOne).toHaveBeenCalledTimes(1); // unchanged from markDispatched

    h.outboxFindOneLean.mockResolvedValueOnce(makeRow({ attempts: 3, maxAttempts: 3 }));
    h.outboxFindOneAndUpdateLean.mockResolvedValueOnce(makeRow({ status: "dead", lastError: "fatal" }));
    const deadNow = await repo.markFailed("evt-1", "fatal");
    expect(deadNow?.status).toBe("dead");
    expect(h.dlqUpdateOne).toHaveBeenCalledTimes(2);

    h.outboxFindOneLean.mockResolvedValueOnce(makeRow({ attempts: 1, maxAttempts: 3 }));
    h.outboxFindOneAndUpdateLean.mockResolvedValueOnce(null);
    expect(await repo.markFailed("evt-1", "race")).toBeNull();

    // upsertConsumerOffset & recordDispatchRun
    await repo.upsertConsumerOffset({
      consumerId: "c-1",
      topic: "news.created",
      eventId: "evt-1",
      dispatchedAt: "2026-03-01T12:05:00.000Z",
    });
    expect(h.offsetUpdateOne).toHaveBeenCalledTimes(1);
    await repo.recordDispatchRun({
      id: "run-1",
      consumerId: "c-1",
      provider: "kafka",
      startedAt: "2026-03-01T12:00:00.000Z",
      finishedAt: "2026-03-01T12:00:01.000Z",
      claimed: 1,
      dispatched: 1,
      failed: 0,
      dead: 0,
      status: "success",
      reason: null,
    });
    expect(h.dispatchRunCreate).toHaveBeenCalledTimes(1);

    // deleteByEventIdPrefix empty vs regex-escaped
    expect(await repo.deleteByEventIdPrefix("   ")).toBe(0);
    h.outboxDeleteMany.mockResolvedValueOnce({ deletedCount: 4 });
    expect(await repo.deleteByEventIdPrefix("test.evt+1")).toBe(4);
    expect(h.dlqDeleteMany).toHaveBeenCalledTimes(1);
    expect(h.auditDeleteMany).toHaveBeenCalledTimes(1);
  });

  it("covers EventOutboxRepository DLQ listing, replay outcomes, batch replay, and stats", async () => {
    const h = await loadOutboxHarness();
    const repo = new h.mod.EventOutboxRepository();
    const now = new Date("2026-03-01T12:00:00.000Z");

    h.dlqAggregate.mockResolvedValueOnce([
      {
        id: "evt-dead-1",
        eventId: "evt-dead-1",
        firstDeadAt: now,
        lastDeadAt: now,
        deadCount: 1,
        replayCount: 0,
        lastReplayAt: null,
        status: "dead",
        createdAt: now,
        updatedAt: now,
        event: makeRow({ eventId: "evt-dead-1", topic: "news.created", status: "dead" }),
      },
    ]);
    const deadList = await repo.listDeadLetters({ topic: "news.created", status: "dead", limit: 10 });
    expect(deadList).toHaveLength(1);
    expect(deadList[0]).toMatchObject({ eventId: "evt-dead-1", topic: "news.created", status: "dead" });

    h.auditFindLean.mockResolvedValueOnce([{ id: "aud-1", eventId: "evt-dead-1", requestedAt: now }]);
    const audits = await repo.listDeadLetterReplayAudit({ eventId: "evt-dead-1", limit: 5 });
    expect(audits[0].requestedAt).toBe(now.toISOString());

    h.auditFindLean.mockResolvedValueOnce([]);
    await repo.listDeadLetterReplayAudit();

    // replayDeadLetter: not_found, already_queued, not_dead, dead (resetAttempts true & false)
    h.outboxFindOneLean.mockResolvedValueOnce(null);
    const resNotFound = await repo.replayDeadLetter("evt-missing");
    expect(resNotFound.outcome).toBe("not_found");

    h.outboxFindOneLean.mockResolvedValueOnce(makeRow({ eventId: "evt-p", status: "pending", attempts: 1 }));
    const resQueued = await repo.replayDeadLetter("evt-p");
    expect(resQueued.outcome).toBe("already_queued");

    h.outboxFindOneLean.mockResolvedValueOnce(makeRow({ eventId: "evt-d", status: "dispatched", attempts: 1 }));
    const resNotDead = await repo.replayDeadLetter("evt-d");
    expect(resNotDead.outcome).toBe("not_dead");

    h.outboxFindOneLean.mockResolvedValueOnce(makeRow({ eventId: "evt-dead-1", status: "dead", attempts: 3, lastError: "err" }));
    const resRequeued = await repo.replayDeadLetter("evt-dead-1", { requestedBy: "admin", reason: "fixed" });
    expect(resRequeued).toMatchObject({ outcome: "requeued", previousStatus: "dead", nextStatus: "pending" });

    // Batch replay with mixed outcomes
    h.dlqAggregate.mockResolvedValueOnce([
      {
        id: "evt-dead-a",
        eventId: "evt-dead-a",
        firstDeadAt: now,
        lastDeadAt: now,
        deadCount: 1,
        replayCount: 0,
        lastReplayAt: null,
        status: "dead",
        createdAt: now,
        updatedAt: now,
        event: makeRow({ eventId: "evt-dead-a", status: "dead" }),
      },
      {
        id: "evt-dead-b",
        eventId: "evt-dead-b",
        firstDeadAt: now,
        lastDeadAt: now,
        deadCount: 1,
        replayCount: 0,
        lastReplayAt: null,
        status: "dead",
        createdAt: now,
        updatedAt: now,
        event: makeRow({ eventId: "evt-dead-b", status: "dead" }),
      },
    ]);
    h.outboxFindOneLean
      .mockResolvedValueOnce(makeRow({ eventId: "evt-dead-a", status: "dead", attempts: 3 }))
      .mockResolvedValueOnce(makeRow({ eventId: "evt-dead-b", status: "dispatched", attempts: 2 }));
    const batchResult = await repo.replayDeadLetters({ resetAttempts: false });
    expect(batchResult).toMatchObject({ requested: 2, requeued: 1, skipped: 1 });

    // getStats
    h.outboxAggregate.mockResolvedValueOnce([
      { _id: "pending", count: 2 },
      { _id: "dispatched", count: 5 },
      { _id: "dead", count: 1 },
    ]);
    h.outboxCountDocuments.mockResolvedValueOnce(2);
    h.dlqAggregate.mockResolvedValueOnce([
      { _id: "dead", count: 1 },
      { _id: "resolved", count: 3 },
    ]);
    h.auditEstimatedCount.mockResolvedValueOnce(4);
    h.dispatchRunEstimatedCount.mockResolvedValueOnce(7);

    const stats = await repo.getStats();
    expect(stats).toEqual({
      total: 8,
      pending: 2,
      processing: 0,
      failed: 0,
      dispatched: 5,
      dead: 1,
      deadLetterOpen: 1,
      deadLetterRequeued: 0,
      deadLetterResolved: 3,
      deadLetterReplayAudit: 4,
      due: 2,
      dispatchRuns: 7,
    });
  });

  it("covers EventOutboxDispatcher dispatchOnce mixed providers, dead/unavailable, disabled mode, pollOnce error, and singletons", async () => {
    const h = await loadOutboxHarness({ routingMode: "policy" });

    // Disabled dispatcher
    const disabled = new h.mod.EventOutboxDispatcher(undefined, undefined, { enabled: false });
    expect(await disabled.checkReadiness()).toBe(true);
    expect(await disabled.dispatchOnce()).toMatchObject({ skipped: true, reason: "disabled", provider: "mixed" });
    expect(await disabled.start()).toMatchObject({ started: true, enabled: false, connected: false });
    await disabled.stop();

    // Policy-routed dispatchOnce: evt-1 -> kafka (succeeds), evt-2 -> rabbitmq (fails -> dead)
    const repoMock = {
      claimBatch: vi.fn(async () => [
        makeRow({ eventId: "evt-1", topic: "kafka.topic", attempts: 1 }),
        makeRow({ eventId: "evt-2", topic: "rabbit.topic", attempts: 2 }),
      ]),
      markDispatched: vi.fn(async () => makeRow({ eventId: "evt-1", status: "dispatched", dispatchedAt: new Date() })),
      upsertConsumerOffset: vi.fn(async () => undefined),
      markFailed: vi.fn(async () => makeRow({ eventId: "evt-2", status: "dead" })),
      recordDispatchRun: vi.fn(async () => undefined),
    };
    h.rabbitPublisher.publish.mockRejectedValueOnce(new Error("RABBITMQ_URL is required for rabbitmq"));

    const mixedDispatcher = new h.mod.EventOutboxDispatcher(repoMock as any, undefined, {
      enabled: true,
      consumerId: "c-mixed",
      pollIntervalMs: 60_000,
    });
    const partialRes = await mixedDispatcher.dispatchOnce();
    expect(partialRes).toEqual({
      claimed: 2,
      dispatched: 1,
      failed: 0,
      dead: 1,
      skipped: false,
      reason: "ok",
      provider: "mixed",
    });

    // All fail with broker unavailable
    repoMock.claimBatch.mockResolvedValueOnce([makeRow({ eventId: "evt-3", topic: "rabbit.topic", attempts: 1 })]);
    h.rabbitPublisher.publish.mockRejectedValueOnce(new Error("RABBITMQ_URL is required for rabbitmq"));
    const unavailableRes = await mixedDispatcher.dispatchOnce();
    expect(unavailableRes).toMatchObject({
      claimed: 1,
      dispatched: 0,
      dead: 1,
      reason: "broker_unavailable",
      provider: "rabbitmq",
    });

    // Start when already started & pollOnce error catch + duplicate stop()
    repoMock.claimBatch.mockRejectedValueOnce(new Error("mongo down"));
    const s1 = await mixedDispatcher.start();
    const s2 = await mixedDispatcher.start();
    expect(s1.started).toBe(true);
    expect(s2.started).toBe(true);
    await vi.waitFor(() => expect(h.loggerError).toHaveBeenCalled());
    await Promise.all([mixedDispatcher.stop(), mixedDispatcher.stop()]);
    expect(h.closeAllEventBrokerPublishers).toHaveBeenCalled();

    // Singleton helpers
    const singleton1 = h.mod.getEventOutboxDispatcher();
    const singleton2 = h.mod.getEventOutboxDispatcher();
    expect(singleton1).toBe(singleton2);
    await h.mod.startEventOutboxDispatcher();
    await h.mod.stopEventOutboxDispatcher();
  });
});

describe("runtimeAdmin full coverage", () => {
  async function loadRuntimeAdminHarness(options?: {
    envFileContent?: string;
    writable?: string;
    masterKey?: string;
  }) {
    vi.resetModules();
    process.env.SKIP_DOTENV_LOAD = "true";
    const file = makeTempEnvPath(options?.envFileContent);
    process.env.RUNTIME_CONFIG_FILE = file;
    process.env.RUNTIME_CONFIG_WRITABLE = options?.writable ?? "true";
    if (options?.masterKey === undefined) {
      delete process.env.RUNTIME_SECRETS_MASTER_KEY;
    } else {
      process.env.RUNTIME_SECRETS_MASTER_KEY = options.masterKey;
    }

    const findLean = vi.fn(async () => []);
    const findOneLean = vi.fn(async () => null);
    const updateOne = vi.fn(async () => ({ acknowledged: true }));
    const deleteOne = vi.fn(async () => ({ deletedCount: 1 }));
    const countDocuments = vi.fn(async () => 0);

    vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
      RuntimeSecretModel: {
        find: vi.fn(() => ({ lean: findLean })),
        findOne: vi.fn(() => ({ lean: findOneLean })),
        updateOne,
        deleteOne,
        countDocuments,
      },
    }));

    const loggerWarn = vi.fn();
    const loggerInfo = vi.fn();
    const loggerError = vi.fn();
    vi.doMock("../src/utils/logger.js", () => ({
      logger: { warn: loggerWarn, info: loggerInfo, error: loggerError, debug: vi.fn() },
    }));

    const mod = await import("../src/services/runtimeAdmin.js");
    const cryptoMod = await import("../src/infrastructure/security/runtimeSecretCrypto.js");
    return {
      mod,
      cryptoMod,
      file,
      findLean,
      findOneLean,
      updateOne,
      deleteOne,
      countDocuments,
      loggerWarn,
      loggerInfo,
      loggerError,
    };
  }

  it("covers migrateLegacyPlaintextRabbitMqSecret edge cases and existing encrypted secret precedence", async () => {
    // Missing file / empty
    const hEmpty = await loadRuntimeAdminHarness();
    expect(await hEmpty.mod.migrateLegacyPlaintextRabbitMqSecret()).toEqual({ migrated: false, stripped: false });

    // Invalid URL
    const hInvalid = await loadRuntimeAdminHarness({ envFileContent: "RABBITMQ_URL=not-a-valid-url\n" });
    await expect(hInvalid.mod.migrateLegacyPlaintextRabbitMqSecret()).rejects.toThrow(/not a valid URL/i);

    // Non-amqp protocol
    const hHttp = await loadRuntimeAdminHarness({ envFileContent: "RABBITMQ_URL=https://broker.example.test\n" });
    await expect(hHttp.mod.migrateLegacyPlaintextRabbitMqSecret()).rejects.toThrow(/must use amqp or amqps/i);

    // Non-credential amqp URL
    const hNoCred = await loadRuntimeAdminHarness({ envFileContent: "RABBITMQ_URL=amqp://broker.example.test:5672\n" });
    expect(await hNoCred.mod.migrateLegacyPlaintextRabbitMqSecret()).toEqual({ migrated: false, stripped: false });

    // Existing encrypted secret wins over legacy plaintext and strips file
    const masterSecret = "master-secret-at-least-32-chars-long";
    const hExisting = await loadRuntimeAdminHarness({
      envFileContent: "# comment\nbadline\nLOG_LEVEL=info\nRABBITMQ_URL=amqp://old:pass@broker.example.test/v\n",
      masterKey: masterSecret,
    });
    const key = hExisting.cryptoMod.resolveRuntimeSecretMasterKey(true)!;
    const encryptedExisting = hExisting.cryptoMod.encryptRuntimeSecret(
      "amqps://preferred:newpass@broker.example.test/prod",
      key,
    );
    hExisting.findOneLean.mockResolvedValueOnce({ _id: "RABBITMQ_URL", encryptedValue: encryptedExisting });

    const res = await hExisting.mod.migrateLegacyPlaintextRabbitMqSecret();
    expect(res).toEqual({ migrated: false, stripped: true });
    expect(process.env.RABBITMQ_URL).toBe("amqps://preferred:newpass@broker.example.test/prod");
    expect(fs.readFileSync(hExisting.file, "utf-8")).not.toContain("RABBITMQ_URL");
  });

  it("covers hydrateRuntimeSecretsFromDb and getRuntimeSecretsReadiness across empty, missing key, valid, unknown, and corrupt rows", async () => {
    const masterSecret = "master-secret-at-least-32-chars-long";
    const h = await loadRuntimeAdminHarness({ masterKey: masterSecret });
    const key = h.cryptoMod.resolveRuntimeSecretMasterKey(true)!;

    // Empty rows -> hydrated=true
    h.findLean.mockResolvedValueOnce([]);
    expect(await h.mod.hydrateRuntimeSecretsFromDb()).toEqual({ loaded: 0, failed: 0, skipped: false });

    // Cached skip when force=false
    expect(await h.mod.hydrateRuntimeSecretsFromDb(false)).toEqual({ loaded: 0, failed: 0, skipped: true });

    // Missing master key with rows present
    delete process.env.RUNTIME_SECRETS_MASTER_KEY;
    h.findLean.mockResolvedValueOnce([{ _id: "OPENAI_API_KEY", encryptedValue: "v1.bad" }]);
    const noKeyRes = await h.mod.hydrateRuntimeSecretsFromDb(true);
    expect(noKeyRes).toEqual({ loaded: 0, failed: 1, skipped: true });
    expect(h.loggerWarn).toHaveBeenCalled();

    // Valid master key + valid row + unknown key + corrupt row
    process.env.RUNTIME_SECRETS_MASTER_KEY = masterSecret;
    const encOpenAi = h.cryptoMod.encryptRuntimeSecret("test-openai-value", key);
    h.findLean.mockResolvedValueOnce([
      { _id: "UNKNOWN_KEY", encryptedValue: "ignored" },
      { _id: "OPENAI_API_KEY", encryptedValue: encOpenAi },
      { _id: "SERPER_API_KEY", encryptedValue: "v1.corrupted" },
    ]);
    const hydrated = await h.mod.hydrateRuntimeSecretsFromDb(true, { log: true });
    expect(hydrated).toEqual({ loaded: 1, failed: 1, skipped: false });
    expect(process.env.OPENAI_API_KEY).toBe("test-openai-value");
    expect(h.loggerError).toHaveBeenCalled();
    expect(h.loggerInfo).toHaveBeenCalled();

    // Also test log: false branch
    h.findLean.mockResolvedValueOnce([{ _id: "SERPER_API_KEY", encryptedValue: "v1.corrupted" }]);
    const silent = await h.mod.hydrateRuntimeSecretsFromDb(true, { log: false });
    expect(silent).toEqual({ loaded: 0, failed: 1, skipped: false });

    // Readiness check
    h.countDocuments.mockResolvedValueOnce(3);
    expect(await h.mod.getRuntimeSecretsReadiness()).toEqual({
      persistedSecretCount: 3,
      masterKeyConfigured: true,
    });
  });

  it("covers listConfig, updateConfig, listSecrets, setSecret, and clearSecret validation and persistence", async () => {
    const masterSecret = "master-secret-at-least-32-chars-long";
    const h = await loadRuntimeAdminHarness({ masterKey: masterSecret });

    // listConfig when file does not exist yet
    const initialList = h.mod.listConfig();
    expect(initialList.some((c) => c.key === "LOG_LEVEL")).toBe(true);

    // updateConfig validation errors
    expect(() => h.mod.updateConfig("NON_EXISTENT_KEY", "1")).toThrow("unsupported config key");
    expect(() => h.mod.updateConfig("LOG_LEVEL", "   ")).toThrow("value cannot be empty");
    expect(() => h.mod.updateConfig("LOG_LEVEL", "invalid_level")).toThrow("value must be one of:");
    expect(() => h.mod.updateConfig("REQUEST_TIMEOUT_SECONDS", "abc")).toThrow("invalid integer value");
    expect(() => h.mod.updateConfig("REQUEST_RATE_LIMIT_SECONDS", "abc")).toThrow("invalid float value");
    expect(() => h.mod.updateConfig("EVENT_OUTBOX_ENABLED", "maybe")).toThrow("invalid boolean value");

    // Valid updates across types (creates file via ensureEnvFile)
    expect(h.mod.updateConfig("LOG_LEVEL", "debug").value).toBe("debug");
    expect(h.mod.updateConfig("REQUEST_TIMEOUT_SECONDS", "45").value).toBe("45");
    expect(h.mod.updateConfig("REQUEST_RATE_LIMIT_SECONDS", "2.5").value).toBe("2.5");
    expect(h.mod.updateConfig("EVENT_OUTBOX_ENABLED", "yes").value).toBe("true");
    expect(h.mod.updateConfig("EVENT_OUTBOX_ENABLED", "off").value).toBe("false");

    // Verify file persistence & read-back after deleting process.env key
    delete process.env.REQUEST_TIMEOUT_SECONDS;
    const fromFile = h.mod.listConfig().find((c) => c.key === "REQUEST_TIMEOUT_SECONDS");
    expect(fromFile?.value).toBe("45");

    // Read-only config update error
    process.env.RUNTIME_CONFIG_WRITABLE = "false";
    expect(() => h.mod.updateConfig("LOG_LEVEL", "info")).toThrow(/deployment-managed/i);
    process.env.RUNTIME_CONFIG_WRITABLE = "true";

    // setSecret & clearSecret validation & execution
    await expect(h.mod.setSecret("BAD_SECRET", "val")).rejects.toThrow("unsupported secret key");
    await expect(h.mod.setSecret("OPENAI_API_KEY", "   ")).rejects.toThrow("secret value cannot be empty");
    await expect(h.mod.clearSecret("BAD_SECRET")).rejects.toThrow("unsupported secret key");

    // Pre-seed secret in file to exercise stripSecretFromEnvFile
    fs.appendFileSync(h.file, "OPENAI_API_KEY=stale-plain\n", "utf-8");
    const setShort = await h.mod.setSecret("OPENAI_API_KEY", "short");
    expect(setShort).toEqual({ key: "OPENAI_API_KEY", configured: true, maskedPreview: "*****" });
    expect(fs.readFileSync(h.file, "utf-8")).not.toContain("OPENAI_API_KEY");
    expect(process.env.OPENAI_API_KEY).toBe("short");

    // listSecrets with DB row + env fallback
    h.findLean.mockResolvedValueOnce([{ _id: "OPENAI_API_KEY", maskedPreview: "*****" }]);
    process.env.SERPER_API_KEY = "long-serper-value";
    const secrets = await h.mod.listSecrets();
    expect(secrets.find((s) => s.key === "OPENAI_API_KEY")).toEqual({
      key: "OPENAI_API_KEY",
      configured: true,
      maskedPreview: "*****",
    });
    expect(secrets.find((s) => s.key === "SERPER_API_KEY")).toEqual({
      key: "SERPER_API_KEY",
      configured: true,
      maskedPreview: "lon***ue",
    });

    // clearSecret
    const cleared = await h.mod.clearSecret("OPENAI_API_KEY");
    expect(cleared).toEqual({ key: "OPENAI_API_KEY", configured: false, maskedPreview: null });
    expect(process.env.OPENAI_API_KEY).toBeUndefined();
    expect(h.deleteOne).toHaveBeenCalledWith({ _id: "OPENAI_API_KEY" });
  });
});
