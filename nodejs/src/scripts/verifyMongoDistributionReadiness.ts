import { connectToDatabase, disconnectFromDatabase } from "../infrastructure/mongodb/connection.js";
import { mongoDistributionPolicy, type MongoShardKeyDirection } from "../infrastructure/mongodb/distributionPolicy.js";
import { authoritativeMongoModels } from "../infrastructure/mongodb/models.js";

function hasPrefix(key: Record<string, unknown>, proposedKey: ReadonlyArray<readonly [string, MongoShardKeyDirection]>): boolean {
  const entries = Object.entries(key);
  return proposedKey.every(([field, direction], offset) => entries[offset]?.[0] === field && entries[offset]?.[1] === direction);
}

async function main() {
  const connection = await connectToDatabase();
  const db = connection.db;
  if (!db) throw new Error("MongoDB connection has no active database handle.");

  const hello = await db.admin().command({ hello: 1 });
  const topology = hello?.msg === "isdbgrid" ? "sharded-cluster" : hello?.setName ? "replica-set" : "standalone";
  const modelByCollection = new Map(authoritativeMongoModels.map((model) => [model.collection.name, model]));
  const failures: string[] = [];

  if (topology === "standalone") failures.push("standalone MongoDB cannot satisfy transactional persistence requirements");
  if (topology === "sharded-cluster" && String(mongoDistributionPolicy.shardingDecision) !== "approved") {
    failures.push("a sharded cluster is active but the repository policy has no approved shard keys");
  }

  const candidates = await Promise.all(mongoDistributionPolicy.candidates.map(async (candidate) => {
    const model = modelByCollection.get(candidate.collection);
    if (!model) throw new Error(`Unknown candidate collection: ${candidate.collection}`);
    const indexes = await model.collection.indexes();
    const supportingIndexes = indexes.filter((index) => hasPrefix(index.key, candidate.proposedKey)).map((index) => index.name);
    const incompatibleUniqueIndexes = indexes
      .filter((index) => index.name !== "_id_" && index.unique && !hasPrefix(index.key, candidate.proposedKey))
      .map((index) => index.name);
    const stats = await db.command({ collStats: candidate.collection, scale: 1 });
    return {
      collection: candidate.collection,
      documents: Number(stats.count || 0),
      storageBytes: Number(stats.storageSize || 0),
      totalIndexBytes: Number(stats.totalIndexSize || 0),
      proposedKey: Object.fromEntries(candidate.proposedKey),
      supportingIndexes,
      incompatibleUniqueIndexes,
      decision: "deferred",
      blockers: candidate.blockers,
    };
  }));

  const report = {
    ok: failures.length === 0,
    database: db.databaseName,
    topology,
    replicaSet: hello?.setName || null,
    writableEndpoint: topology === "sharded-cluster" || Boolean(hello?.isWritablePrimary),
    policyVersion: mongoDistributionPolicy.version,
    shardingDecision: mongoDistributionPolicy.shardingDecision,
    candidates,
    failures,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (failures.length) process.exitCode = 1;
}

main()
  .catch((error) => {
    process.stderr.write(`mongo:distribution-readiness failed: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectFromDatabase();
  });
