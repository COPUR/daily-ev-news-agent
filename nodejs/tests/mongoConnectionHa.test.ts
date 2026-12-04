import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const baseEnv = {
  MONGODB_URI: "mongodb://127.0.0.1:27017/daily_ev_news_agent?replicaSet=rs0",
  MONGODB_REQUIRE_REPLICA_SET: true,
  MONGODB_REQUIRE_HA: false,
  MONGODB_AUTO_INDEX: false,
  MONGODB_MAX_POOL_SIZE: 40,
  MONGODB_MIN_POOL_SIZE: 2,
  MONGODB_SERVER_SELECTION_TIMEOUT_MS: 10_000,
  MONGODB_SOCKET_TIMEOUT_MS: 120_000,
  MONGODB_MAX_IDLE_TIME_MS: 60_000,
  MONGODB_TRANSACTION_MAX_COMMIT_TIME_MS: 15_000,
  NODE_ENV: "test",
  LOG_LEVEL_RESOLVED: "silent",
  VERBOSE_LOGS: false,
};

function createMockHarness(overrides?: {
  env?: Partial<typeof baseEnv>;
  hello?: Record<string, unknown>;
  replStatus?: Record<string, unknown>;
  replConfig?: Record<string, unknown>;
  transactionResult?: unknown;
  transactionError?: Error;
}) {
  const client = new EventEmitter();
  const command = vi.fn(async (cmd: Record<string, unknown>) => {
    if ("ping" in cmd) return { ok: 1 };
    if ("hello" in cmd) return overrides?.hello ?? { setName: "rs0", isWritablePrimary: true };
    if ("replSetGetStatus" in cmd) {
      return overrides?.replStatus ?? {
        set: "rs0",
        members: [
          { _id: 0, name: "m1:27017", stateStr: "PRIMARY", health: 1, optimeDate: new Date("2026-12-04T10:00:00Z") },
          { _id: 1, name: "m2:27017", stateStr: "SECONDARY", health: 1, optimeDate: new Date("2026-12-04T10:00:00Z") },
          { _id: 2, name: "m3:27017", stateStr: "SECONDARY", health: 1, optimeDate: new Date("2026-12-04T10:00:00Z") },
        ],
      };
    }
    if ("replSetGetConfig" in cmd) {
      return {
        config: overrides?.replConfig ?? {
          members: [
            { _id: 0, host: "m1:27017", votes: 1 },
            { _id: 1, host: "m2:27017", votes: 1 },
            { _id: 2, host: "m3:27017", votes: 1 },
          ],
        },
      };
    }
    return { ok: 1 };
  });

  const connection = new EventEmitter() as EventEmitter & {
    readyState: number;
    name: string;
    db: { admin: () => { command: typeof command } };
    getClient: () => EventEmitter;
    transaction: ReturnType<typeof vi.fn>;
  };
  connection.readyState = 0;
  connection.name = "daily_ev_news_agent";
  connection.db = { admin: () => ({ command }) };
  connection.getClient = () => client;
  connection.transaction = vi.fn(async (work: (session: unknown) => Promise<unknown>) => {
    if (overrides?.transactionError) throw overrides.transactionError;
    return overrides?.transactionResult ?? work({ id: "session-1" });
  });

  const mongooseMock = {
    set: vi.fn(),
    connect: vi.fn(async () => {
      connection.readyState = 1;
      return mongooseMock;
    }),
    disconnect: vi.fn(async () => {
      connection.readyState = 0;
    }),
    connection,
    models: {},
    model: vi.fn(),
  };

  const observeMongoCommand = vi.fn();
  const observeMongoPoolCheckoutFailure = vi.fn();
  const observeMongoTransaction = vi.fn();
  const setMongoPoolTelemetry = vi.fn();
  const syncIndexes = vi.fn(async () => []);
  const reconcileDuplicateActiveInternalAuthTokens = vi.fn(async () => ({ revokedTokens: 0 }));

  return {
    client,
    command,
    connection,
    mongooseMock,
    observeMongoCommand,
    observeMongoPoolCheckoutFailure,
    observeMongoTransaction,
    setMongoPoolTelemetry,
    syncIndexes,
    reconcileDuplicateActiveInternalAuthTokens,
    env: { ...baseEnv, ...(overrides?.env || {}) },
  };
}

async function loadConnectionModule(harness: ReturnType<typeof createMockHarness>) {
  vi.resetModules();
  vi.doMock("mongoose", () => ({ default: harness.mongooseMock, Schema: class {} }));
  vi.doMock("../src/config/env.js", () => ({ env: harness.env }));
  vi.doMock("../src/infrastructure/observability/reliabilityMetrics.js", () => ({
    observeMongoCommand: harness.observeMongoCommand,
    observeMongoPoolCheckoutFailure: harness.observeMongoPoolCheckoutFailure,
    observeMongoTransaction: harness.observeMongoTransaction,
    setMongoPoolTelemetry: harness.setMongoPoolTelemetry,
  }));
  vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
    authoritativeMongoModels: [{ syncIndexes: harness.syncIndexes }],
  }));
  vi.doMock("../src/infrastructure/mongodb/internalAuthTokenReconciliation.js", () => ({
    reconcileDuplicateActiveInternalAuthTokens: harness.reconcileDuplicateActiveInternalAuthTokens,
  }));
  return import("../src/infrastructure/mongodb/connection.js");
}

describe("MongoDB HA connection & majority durability", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("connects with majority writeConcern, wires pool/command telemetry, and pings replica-set primary", async () => {
    const harness = createMockHarness();
    const mod = await loadConnectionModule(harness);

    await mod.connectToDatabase();
    expect(harness.mongooseMock.connect).toHaveBeenCalledWith(
      harness.env.MONGODB_URI,
      expect.objectContaining({
        retryWrites: true,
        retryReads: true,
        writeConcern: { w: "majority", j: true },
        monitorCommands: true,
      }),
    );

    harness.client.emit("commandSucceeded", { commandName: "find", duration: 4 });
    harness.client.emit("commandFailed", { commandName: "insert", duration: 9 });
    harness.client.emit("connectionPoolCreated", { address: "m1:27017", options: { maxPoolSize: 20 } });
    harness.client.emit("connectionCheckOutStarted", { address: "m1:27017" });
    harness.client.emit("connectionCheckedOut", { address: "m1:27017" });
    harness.client.emit("connectionCheckOutFailed", { address: "m1:27017" });
    harness.client.emit("connectionCheckedIn", { address: "m1:27017" });
    harness.client.emit("connectionPoolClosed", { address: "m1:27017" });

    expect(harness.observeMongoCommand).toHaveBeenCalledTimes(2);
    expect(harness.observeMongoPoolCheckoutFailure).toHaveBeenCalledTimes(1);

    const ping = await mod.pingDatabase();
    expect(ping).toEqual({
      database: "daily_ev_news_agent",
      topology: "replica-set",
      replicaSet: "rs0",
      writablePrimary: true,
    });

    await mod.disconnectFromDatabase();
    expect(harness.mongooseMock.disconnect).toHaveBeenCalledTimes(1);
  });

  it("rejects standalone MongoDB when MONGODB_REQUIRE_REPLICA_SET is true", async () => {
    const harness = createMockHarness({ hello: { isWritablePrimary: true } });
    const mod = await loadConnectionModule(harness);

    await expect(mod.connectToDatabase()).rejects.toThrow(/replica set/i);
    expect(harness.mongooseMock.disconnect).toHaveBeenCalledTimes(1);
  });

  it("enforces 3-member HA URI and quorum when MONGODB_REQUIRE_HA is true", async () => {
    const badUriHarness = createMockHarness({
      env: {
        MONGODB_REQUIRE_HA: true,
        MONGODB_URI: "mongodb://127.0.0.1:27017/daily_ev_news_agent?replicaSet=rs0&directConnection=true",
      },
    });
    const badUriMod = await loadConnectionModule(badUriHarness);
    await expect(badUriMod.connectToDatabase()).rejects.toThrow(/HA MongoDB URI rejected/i);
    expect(badUriHarness.mongooseMock.connect).not.toHaveBeenCalled();

    const singleMemberHarness = createMockHarness({
      env: {
        MONGODB_REQUIRE_HA: true,
        MONGODB_URI: "mongodb://m1:27017,m2:27017,m3:27017/daily_ev_news_agent?replicaSet=rs0&w=majority",
      },
      replStatus: {
        set: "rs0",
        members: [{ _id: 0, name: "m1:27017", stateStr: "PRIMARY", health: 1 }],
      },
      replConfig: {
        members: [{ _id: 0, host: "m1:27017", votes: 1 }],
      },
    });
    const singleMemberMod = await loadConnectionModule(singleMemberHarness);
    await expect(singleMemberMod.connectToDatabase()).rejects.toThrow(/voting members/i);
    expect(singleMemberHarness.mongooseMock.disconnect).toHaveBeenCalledTimes(1);

    const healthyHaHarness = createMockHarness({
      env: {
        MONGODB_REQUIRE_HA: true,
        MONGODB_URI: "mongodb://m1:27017,m2:27017,m3:27017/daily_ev_news_agent?replicaSet=rs0&w=majority",
      },
    });
    const healthyHaMod = await loadConnectionModule(healthyHaHarness);
    await expect(healthyHaMod.connectToDatabase()).resolves.toBe(healthyHaHarness.connection);
  });

  it("executes transactions with snapshot/majority/primary and records commit/abort metrics", async () => {
    const okHarness = createMockHarness();
    const okMod = await loadConnectionModule(okHarness);
    await expect(okMod.withMongoTransaction(async () => "committed-ok")).resolves.toBe("committed-ok");
    expect(okHarness.connection.transaction).toHaveBeenCalledWith(expect.any(Function), {
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority", j: true },
      readPreference: "primary",
      maxCommitTimeMS: 15_000,
    });
    expect(okHarness.observeMongoTransaction).toHaveBeenCalledWith("committed");

    const failHarness = createMockHarness({ transactionError: new Error("write_conflict") });
    const failMod = await loadConnectionModule(failHarness);
    await expect(failMod.withMongoTransaction(async () => "never")).rejects.toThrow("write_conflict");
    expect(failHarness.observeMongoTransaction).toHaveBeenCalledWith("aborted");
  });

  it("reconciles duplicate auth tokens before syncing indexes", async () => {
    const harness = createMockHarness();
    harness.reconcileDuplicateActiveInternalAuthTokens.mockResolvedValue({ revokedTokens: 2 });
    const mod = await loadConnectionModule(harness);

    await mod.ensureMongoIndexes();
    expect(harness.reconcileDuplicateActiveInternalAuthTokens).toHaveBeenCalledTimes(1);
    expect(harness.syncIndexes).toHaveBeenCalledTimes(1);
  });
});
