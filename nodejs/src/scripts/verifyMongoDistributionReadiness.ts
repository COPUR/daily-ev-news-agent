import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectToDatabase, disconnectFromDatabase } from "../infrastructure/mongodb/connection.js";
import { mongoDistributionPolicy, type MongoShardKeyDirection } from "../infrastructure/mongodb/distributionPolicy.js";
import { assessReplicaSetQuorum, type ReplicaSetQuorumAssessment } from "../infrastructure/mongodb/haTopology.js";
import { authoritativeMongoModels } from "../infrastructure/mongodb/models.js";

function hasPrefix(key: Record<string, unknown>, proposedKey: ReadonlyArray<readonly [string, MongoShardKeyDirection]>): boolean {
  const entries = Object.entries(key);
  return proposedKey.every(([field, direction], offset) => entries[offset]?.[0] === field && entries[offset]?.[1] === direction);
}

export type MongoDistributionReadinessReport = {
  ok: boolean;
  database: string;
  topology: "replica-set" | "sharded-cluster" | "standalone";
  replicaSet: string | null;
  writableEndpoint: boolean;
  requireHa: boolean;
  haAssessment: ReplicaSetQuorumAssessment | null;
  policyVersion: string;
  shardingDecision: string;
  candidates: Array<{
    collection: string;
    documents: number;
    storageBytes: number;
    totalIndexBytes: number;
    proposedKey: Record<string, MongoShardKeyDirection>;
    supportingIndexes: string[];
    incompatibleUniqueIndexes: string[];
    decision: "deferred";
    blockers: readonly string[];
  }>;
  failures: string[];
};

export async function evaluateMongoDistributionReadiness(
  options: { requireHa?: boolean } = {},
): Promise<MongoDistributionReadinessReport> {
  const requireHa = Boolean(options.requireHa);
  const connection = await connectToDatabase();
  const db = connection.db;
  if (!db) throw new Error("MongoDB connection has no active database handle.");

  const admin = db.admin();
  const hello = await admin.command({ hello: 1 });
  const topology = hello?.msg === "isdbgrid" ? "sharded-cluster" : hello?.setName ? "replica-set" : "standalone";
  const modelByCollection = new Map(authoritativeMongoModels.map((model) => [model.collection.name, model]));
  const failures: string[] = [];

  if (topology === "standalone") failures.push("standalone MongoDB cannot satisfy transactional persistence requirements");
  if (topology === "sharded-cluster" && String(mongoDistributionPolicy.shardingDecision) !== "approved") {
    failures.push("a sharded cluster is active but the repository policy has no approved shard keys");
  }

  let haAssessment: ReplicaSetQuorumAssessment | null = null;
  if (topology === "replica-set") {
    const [replStatus, replConfigWrap] = await Promise.all([
      admin.command({ replSetGetStatus: 1 }),
      admin.command({ replSetGetConfig: 1 }).catch(() => undefined),
    ]);
    haAssessment = assessReplicaSetQuorum(
      (replStatus || {}) as Record<string, unknown>,
      {
        replConfig: replConfigWrap?.config as Record<string, unknown> | undefined,
        expectedMinVotingMembers: requireHa ? 3 : 1,
      },
    );
    if (requireHa && !haAssessment.ok) {
      failures.push(...haAssessment.errors);
    }
  }

  const candidates = await Promise.all(mongoDistributionPolicy.candidates.map(async (candidate) => {
    const model = modelByCollection.get(candidate.collection);
    if (!model) throw new Error(`Unknown candidate collection: ${candidate.collection}`);
    const indexes = await model.collection.indexes();
    const supportingIndexes = indexes
      .filter((index) => hasPrefix(index.key, candidate.proposedKey))
      .map((index) => index.name)
      .filter((name): name is string => Boolean(name));
    const incompatibleUniqueIndexes = indexes
      .filter((index) => index.name !== "_id_" && index.unique && !hasPrefix(index.key, candidate.proposedKey))
      .map((index) => index.name)
      .filter((name): name is string => Boolean(name));
    const stats = await db.command({ collStats: candidate.collection, scale: 1 });
    return {
      collection: candidate.collection,
      documents: Number(stats.count || 0),
      storageBytes: Number(stats.storageSize || 0),
      totalIndexBytes: Number(stats.totalIndexSize || 0),
      proposedKey: Object.fromEntries(candidate.proposedKey) as Record<string, MongoShardKeyDirection>,
      supportingIndexes,
      incompatibleUniqueIndexes,
      decision: "deferred" as const,
      blockers: candidate.blockers,
    };
  }));

  const report: MongoDistributionReadinessReport = {
    ok: failures.length === 0,
    database: db.databaseName,
    topology,
    replicaSet: hello?.setName || null,
    writableEndpoint: topology === "sharded-cluster" || Boolean(hello?.isWritablePrimary),
    requireHa,
    haAssessment,
    policyVersion: mongoDistributionPolicy.version,
    shardingDecision: mongoDistributionPolicy.shardingDecision,
    candidates,
    failures,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report;
}

export async function runMongoDistributionReadinessCli(
  argv: readonly string[] = process.argv.slice(2),
  envVars: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  try {
    const requireHa = argv.includes("--require-ha") || envVars.MONGODB_REQUIRE_HA === "true";
    const report = await evaluateMongoDistributionReadiness({ requireHa });
    return report.ok ? 0 : 1;
  } finally {
    await disconnectFromDatabase();
  }
}

function isCliEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  runMongoDistributionReadinessCli()
    .then((code) => {
      if (code !== 0) process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`mongo:distribution-readiness failed: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
