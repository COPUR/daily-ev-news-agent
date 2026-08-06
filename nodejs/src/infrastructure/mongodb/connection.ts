import mongoose, { type ClientSession, type Connection } from "mongoose";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import { authoritativeMongoModels } from "./models.js";

let connectPromise: Promise<typeof mongoose> | null = null;
let listenersInstalled = false;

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
      retryWrites: true,
      family: 4,
    }).catch((error) => {
      connectPromise = null;
      throw error;
    });
  }
  await connectPromise;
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
  return mongoose.connection.transaction(work, {
    readConcern: { level: "snapshot" },
    writeConcern: { w: "majority", j: true },
    readPreference: "primary",
    maxCommitTimeMS: env.MONGODB_TRANSACTION_MAX_COMMIT_TIME_MS,
  });
}

export async function ensureMongoIndexes(): Promise<void> {
  await connectToDatabase();
  for (const model of authoritativeMongoModels) {
    await model.syncIndexes();
  }
}
