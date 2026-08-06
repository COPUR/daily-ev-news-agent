import { buildCpoSourceConfigSeeds } from "../services/cpoPricingEngine/sourceCatalog.js";
import { CpoPricingMongoRepository } from "../services/cpoPricingEngine/repository.js";
import { listSupportedCpoReviewers } from "../services/cpoPricing/index.js";

type Options = {
  dryRun: boolean;
};

function parseArgs(argv: string[]): Options {
  let dryRun = false;
  for (const token of argv) {
    if (token === "--dry-run") {
      dryRun = true;
    }
  }
  return { dryRun };
}

function stringify(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export async function syncCpoSourcesToMongo(options: Options): Promise<{
  dryRun: boolean;
  storageAuthority: string;
  seededCount: number;
  createdCount: number;
  updatedCount: number;
  beforeSourceConfigCount: number;
  afterSourceConfigCount: number;
}> {
  const repository = new CpoPricingMongoRepository();
  const beforeStats = await repository.getStats();
  const existing = await repository.listSourceConfigs({ includeDisabled: true });
  const existingMap = new Map(existing.map((item) => [item.cpoKey, item]));
  const seeds = buildCpoSourceConfigSeeds({
    supportedReviewerKeys: listSupportedCpoReviewers(),
  });

  let createdCount = 0;
  let updatedCount = 0;
  for (const seed of seeds) {
    const prior = existingMap.get(seed.cpoKey);
    if (!prior) {
      createdCount += 1;
      continue;
    }
    if (
      prior.cpoName !== seed.cpoName
      || prior.legalNameShort !== seed.legalNameShort
      || prior.priority !== seed.priority
      || prior.scraperKey !== seed.scraperKey
      || prior.sourceType !== seed.sourceType
      || prior.targetUrlHint !== seed.targetUrlHint
      || prior.tenantId !== seed.tenantId
    ) {
      updatedCount += 1;
    }
  }

  if (!options.dryRun) {
    await repository.syncSourceConfigs(seeds);
  }

  const afterStats = options.dryRun ? beforeStats : await repository.getStats();
  return {
    dryRun: options.dryRun,
    storageAuthority: repository.getStorageAuthority(),
    seededCount: seeds.length,
    createdCount,
    updatedCount,
    beforeSourceConfigCount: beforeStats.sourceConfigCount,
    afterSourceConfigCount: afterStats.sourceConfigCount,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = await syncCpoSourcesToMongo(options);
  process.stdout.write(`${stringify(result)}\n`);
}

const entrypointArg = process.argv[1] || "";
if (entrypointArg.endsWith("syncCpoSourcesToMongo.ts") || entrypointArg.endsWith("syncCpoSourcesToMongo.js")) {
  main().catch((error) => {
    process.stderr.write(`cpo:sources:sync failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
