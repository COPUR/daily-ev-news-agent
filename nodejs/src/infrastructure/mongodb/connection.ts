import mongoose, { type ClientSession, type Connection } from "mongoose";
import { env } from "../../config/env.js";
import {
  observeMongoCommand,
  observeMongoPoolCheckoutFailure,
  observeMongoTransaction,
  setMongoPoolTelemetry,
} from "../observability/reliabilityMetrics.js";
import { logger } from "../../utils/logger.js";
import { authoritativeMongoModels } from "./models.js";
import { reconcileDuplicateActiveInternalAuthTokens } from "./internalAuthTokenReconciliation.js";

let connectPromise: Promise<typeof mongoose> | null = null;
let listenersInstalled = false;
const instrumentedClients = new WeakSet<object>();
type PoolState = { checkedOut: number; maxConnections: number; waitQueue: number };
const poolStates = new Map<string, PoolState>();

mongoose.set("bufferCommands", false);
mongoose.set("strictQuery", true);
// Every filter is assembled from validated scalar inputs inside a repository or
// route. Global sanitizeFilter would wrap trusted native operators such as $lt
// and $in in $eq, breaking valid MongoDB predicates.
mongoose.set("sanitizeFilter", false);

function installConnectionListeners() {
  if (listenersInstalled) return;
  listenersInstalled = true;
  mongoose.connection.on("connected", () => logger.info("mongodb_connected"));
  mongoose.connection.on("reconnected", () => logger.info("mongodb_reconnected"));
  mongoose.connection.on("disconnected", () => logger.warn("mongodb_disconnected"));
  mongoose.connection.on("error", (error) => logger.error({ error }, "mongodb_connection_error"));
}

function poolState(addressRaw: unknown): PoolState {
  const address = String(addressRaw || "unknown");
  const current = poolStates.get(address);
  if (current) return current;
  const created = { checkedOut: 0, maxConnections: env.MONGODB_MAX_POOL_SIZE, waitQueue: 0 };
  poolStates.set(address, created);
  return created;
}

function publishPoolTelemetry(): void {
  const totals = [...poolStates.values()].reduce(
    (sum, state) => ({
      checkedOut: sum.checkedOut + state.checkedOut,
      maxConnections: sum.maxConnections + state.maxConnections,
      waitQueue: sum.waitQueue + state.waitQueue,
    }),
    { checkedOut: 0, maxConnections: 0, waitQueue: 0 },
  );
  setMongoPoolTelemetry({
    checkedOut: totals.checkedOut,
    maxConnections: totals.maxConnections || env.MONGODB_MAX_POOL_SIZE,
    waitQueue: totals.waitQueue,
  });
}

function installMongoClientTelemetry(): void {
  const client = mongoose.connection.getClient();
  if (instrumentedClients.has(client)) return;
  instrumentedClients.add(client);
  publishPoolTelemetry();

  client.on("commandSucceeded", (event) => {
    observeMongoCommand({ commandName: event.commandName, outcome: "success", durationMs: event.duration });
  });
  client.on("commandFailed", (event) => {
    observeMongoCommand({ commandName: event.commandName, outcome: "failed", durationMs: event.duration });
  });
  client.on("connectionPoolCreated", (event) => {
    const state = poolState(event.address);
    state.maxConnections = Math.max(1, Number(event.options.maxPoolSize || env.MONGODB_MAX_POOL_SIZE));
    publishPoolTelemetry();
  });
  client.on("connectionCheckOutStarted", (event) => {
    poolState(event.address).waitQueue += 1;
    publishPoolTelemetry();
  });
  client.on("connectionCheckedOut", (event) => {
    const state = poolState(event.address);
    state.waitQueue = Math.max(0, state.waitQueue - 1);
    state.checkedOut += 1;
    publishPoolTelemetry();
  });
  client.on("connectionCheckOutFailed", (event) => {
    const state = poolState(event.address);
    state.waitQueue = Math.max(0, state.waitQueue - 1);
    observeMongoPoolCheckoutFailure();
    publishPoolTelemetry();
  });
  client.on("connectionCheckedIn", (event) => {
    const state = poolState(event.address);
    state.checkedOut = Math.max(0, state.checkedOut - 1);
    publishPoolTelemetry();
  });
  client.on("connectionPoolClosed", (event) => {
    poolStates.delete(String(event.address || "unknown"));
    publishPoolTelemetry();
  });
}

export async function connectToDatabase(): Promise<Connection> {
  installConnectionListeners();
  if (mongoose.connection.readyState === 1) return mongoose.connection;
  if (!connectPromise) {
    connectPromise = mongoose.connect(env.MONGODB_URI, {
      maxPoolSize: env.MONGODB_MAX_POOL_SIZE,
      minPoolSize: env.MONGODB_MIN_POOL_SIZE,
      serverSelectionTimeoutMS: env.MONGODB_SERVER_SELECTION_TIMEOUT_MS,
      socketTimeoutMS: env.MONGODB_SOCKET_TIMEOUT_MS,
      maxIdleTimeMS: env.MONGODB_MAX_IDLE_TIME_MS,
      autoIndex: env.MONGODB_AUTO_INDEX,
      monitorCommands: true,
      retryWrites: true,
      family: 4,
    }).catch((error) => {
      connectPromise = null;
      throw error;
    });
  }
  await connectPromise;
  installMongoClientTelemetry();
  const hello = await mongoose.connection.db?.admin().command({ hello: 1 });
  const isMongos = hello?.msg === "isdbgrid";
  if (env.MONGODB_REQUIRE_REPLICA_SET && !hello?.setName && !isMongos) {
    await mongoose.disconnect();
    connectPromise = null;
    throw new Error("A MongoDB replica set or mongos endpoint is required for transactional persistence.");
  }
  return mongoose.connection;
}

export async function disconnectFromDatabase(): Promise<void> {
  connectPromise = null;
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  poolStates.clear();
  publishPoolTelemetry();
}

export async function pingDatabase(): Promise<{
  database: string;
  topology: "replica-set" | "sharded-cluster" | "standalone";
  replicaSet: string | null;
  writablePrimary: boolean;
}> {
  await connectToDatabase();
  const admin = mongoose.connection.db?.admin();
  if (!admin) throw new Error("MongoDB connection has no active database handle.");
  await admin.command({ ping: 1 });
  const hello = await admin.command({ hello: 1 });
  const topology = hello?.msg === "isdbgrid" ? "sharded-cluster" : hello?.setName ? "replica-set" : "standalone";
  return {
    database: mongoose.connection.name,
    topology,
    replicaSet: hello?.setName || null,
    writablePrimary: topology === "sharded-cluster" || Boolean(hello?.isWritablePrimary),
  };
}

export async function withMongoTransaction<T>(
  work: (session: ClientSession) => Promise<T>,
): Promise<T> {
  await connectToDatabase();
  try {
    const result = await mongoose.connection.transaction(work, {
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority", j: true },
      readPreference: "primary",
      maxCommitTimeMS: env.MONGODB_TRANSACTION_MAX_COMMIT_TIME_MS,
    });
    observeMongoTransaction("committed");
    return result;
  } catch (error) {
    observeMongoTransaction("aborted");
    throw error;
  }
}

export async function ensureMongoIndexes(): Promise<void> {
  await connectToDatabase();
  const reconciliation = await reconcileDuplicateActiveInternalAuthTokens();
  if (reconciliation.revokedTokens > 0) {
    logger.warn(reconciliation, "internal_auth_duplicate_active_tokens_reconciled");
  }
  for (const model of authoritativeMongoModels) {
    await model.syncIndexes();
  }
}
