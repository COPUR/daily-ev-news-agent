import { mongoDistributionPolicy, type MongoShardKeyDirection } from "../infrastructure/mongodb/distributionPolicy.js";
import { authoritativeMongoModels } from "../infrastructure/mongodb/models.js";

type IndexKey = Record<string, MongoShardKeyDirection>;

function hasPrefix(indexKey: IndexKey, proposedKey: ReadonlyArray<readonly [string, MongoShardKeyDirection]>): boolean {
  const entries = Object.entries(indexKey);
  return proposedKey.every(([field, direction], offset) => {
    const actual = entries[offset];
    return actual?.[0] === field && actual[1] === direction;
  });
}

function main() {
  const failures: string[] = [];
  const modelByCollection = new Map(authoritativeMongoModels.map((model) => [model.collection.name, model]));
  const classified = mongoDistributionPolicy.groups.flatMap((group) => group.collections);
  const duplicates = classified.filter((collection, index) => classified.indexOf(collection) !== index);
  const missing = [...modelByCollection.keys()].filter((collection) => !classified.includes(collection));
  const unknown = classified.filter((collection) => !modelByCollection.has(collection));
  const deferredCollections = mongoDistributionPolicy.groups
    .filter((group) => group.decision === "deferred-candidate")
    .flatMap((group) => group.collections);
  const candidateCollections = mongoDistributionPolicy.candidates.map((candidate) => candidate.collection);

  if (duplicates.length) failures.push(`collections classified more than once: ${[...new Set(duplicates)].join(", ")}`);
  if (missing.length) failures.push(`authoritative collections missing from policy: ${missing.join(", ")}`);
  if (unknown.length) failures.push(`policy contains unknown collections: ${unknown.join(", ")}`);
  const missingCandidates = deferredCollections.filter((collection) => !candidateCollections.includes(collection));
  const unexpectedCandidates = candidateCollections.filter((collection) => !deferredCollections.includes(collection));
  if (missingCandidates.length) failures.push(`deferred collections missing candidate analysis: ${missingCandidates.join(", ")}`);
  if (unexpectedCandidates.length) failures.push(`candidate analysis exists outside deferred groups: ${unexpectedCandidates.join(", ")}`);
  if (mongoDistributionPolicy.shardingDecision !== "deferred" || mongoDistributionPolicy.deploymentTarget !== "replica-set") {
    failures.push("this verifier requires a reviewed policy change before approving a sharded-cluster target");
  }
  if (mongoDistributionPolicy.activationGates.length < 4) failures.push("capacity, working-set, write-throughput, and shard-key-quality gates are required");

  const candidates = mongoDistributionPolicy.candidates.map((candidate) => {
    const model = modelByCollection.get(candidate.collection);
    if (!model) {
      failures.push(`candidate collection has no authoritative model: ${candidate.collection}`);
      return { collection: candidate.collection, supportingIndexes: [], incompatibleUniqueIndexes: [], schemaFieldsPresent: false };
    }

    const missingFields = candidate.proposedKey
      .map(([field]) => field)
      .filter((field) => !model.schema.path(field));
    if (missingFields.length) failures.push(`${candidate.collection} candidate fields absent from schema: ${missingFields.join(", ")}`);
    if (!candidate.targetedQueryShapes.length || !candidate.scatterGatherRisks.length || !candidate.blockers.length) {
      failures.push(`${candidate.collection} must document targeted queries, scatter-gather risks, and blockers`);
    }

    const indexes = model.schema.indexes().map(([key, options]) => ({
      key: key as IndexKey,
      name: String(options.name || Object.entries(key).map(([field, direction]) => `${field}_${direction}`).join("_")),
      unique: Boolean(options.unique),
    }));
    const supportingIndexes = indexes.filter((index) => hasPrefix(index.key, candidate.proposedKey)).map((index) => index.name);
    const incompatibleUniqueIndexes = indexes
      .filter((index) => index.unique && !hasPrefix(index.key, candidate.proposedKey))
      .map((index) => index.name);

    return {
      collection: candidate.collection,
      proposedKey: Object.fromEntries(candidate.proposedKey),
      schemaFieldsPresent: missingFields.length === 0,
      supportingIndexes,
      incompatibleUniqueIndexes,
      state: "deferred",
    };
  });

  const report = {
    ok: failures.length === 0,
    policyVersion: mongoDistributionPolicy.version,
    deploymentTarget: mongoDistributionPolicy.deploymentTarget,
    shardingDecision: mongoDistributionPolicy.shardingDecision,
    authoritativeCollections: modelByCollection.size,
    classifiedCollections: new Set(classified).size,
    activationGates: mongoDistributionPolicy.activationGates,
    candidates,
    failures,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (failures.length) process.exitCode = 1;
}

main();
