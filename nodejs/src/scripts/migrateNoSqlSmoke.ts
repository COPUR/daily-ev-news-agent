import { CpoPricingNoSqlRepository } from "../services/cpoPricingEngine/repository.js";
import { DedupEngineNoSqlRepository } from "../services/dedupEngine/repository.js";
import { runNoSqlMigration } from "./migrateNoSqlData.js";

type Options = {
  dedupRunId: string;
  skipCpo: boolean;
  skipDedup: boolean;
};

function parseArgs(argv: string[]): Options {
  let dedupRunId = "dedup_legacy_sql_bootstrap";
  let skipCpo = false;
  let skipDedup = false;

  for (const token of argv) {
    if (token === "--skip-cpo") {
      skipCpo = true;
      continue;
    }
    if (token === "--skip-dedup") {
      skipDedup = true;
      continue;
    }
    if (token.startsWith("--dedup-run-id=")) {
      const value = token.slice("--dedup-run-id=".length).trim();
      if (value) dedupRunId = value;
      continue;
    }
  }

  return { dedupRunId, skipCpo, skipDedup };
}

function bool(value: unknown): boolean {
  return Boolean(value);
}

function numberOr(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const cpoRepository = new CpoPricingNoSqlRepository();
  const dedupRepository = new DedupEngineNoSqlRepository();

  const before = {
    cpo: options.skipCpo ? null : cpoRepository.getStats(),
    dedup: options.skipDedup ? null : dedupRepository.getStats(),
  };

  const first = await runNoSqlMigration({
    dryRun: false,
    skipCpo: options.skipCpo,
    skipDedup: options.skipDedup,
    dedupRunId: options.dedupRunId,
    auditFile: null,
  });
  const afterFirst = {
    cpo: options.skipCpo ? null : cpoRepository.getStats(),
    dedup: options.skipDedup ? null : dedupRepository.getStats(),
  };

  const second = await runNoSqlMigration({
    dryRun: false,
    skipCpo: options.skipCpo,
    skipDedup: options.skipDedup,
    dedupRunId: options.dedupRunId,
    auditFile: null,
  });
  const afterSecond = {
    cpo: options.skipCpo ? null : cpoRepository.getStats(),
    dedup: options.skipDedup ? null : dedupRepository.getStats(),
  };

  const firstSteps = (first.steps || {}) as Record<string, any>;
  const secondSteps = (second.steps || {}) as Record<string, any>;
  const firstCpo = firstSteps.cpoSources || null;
  const secondCpo = secondSteps.cpoSources || null;
  const firstDedup = firstSteps.dedupSql || null;
  const secondDedup = secondSteps.dedupSql || null;

  const checks = {
    cpoSecondRunNoChanges: options.skipCpo
      ? true
      : numberOr(secondCpo?.createdCount) === 0 && numberOr(secondCpo?.updatedCount) === 0,
    cpoCountsStable: options.skipCpo
      ? true
      : numberOr(afterSecond.cpo?.sourceConfigCount) === numberOr(afterFirst.cpo?.sourceConfigCount),
    dedupSecondRunStable: options.skipDedup
      ? true
      : bool(firstDedup?.skipped) && bool(secondDedup?.skipped)
        ? true
        : numberOr(afterSecond.dedup?.runCount) === numberOr(afterFirst.dedup?.runCount)
          && numberOr(afterSecond.dedup?.candidateFingerprintCount)
            === numberOr(afterFirst.dedup?.candidateFingerprintCount)
          && numberOr(afterSecond.dedup?.clusterCount) === numberOr(afterFirst.dedup?.clusterCount)
          && numberOr(afterSecond.dedup?.clusterMemberCount) === numberOr(afterFirst.dedup?.clusterMemberCount),
  };

  const ok = Object.values(checks).every((value) => value === true);
  const output = {
    startedAt: first.startedAt,
    finishedAt: second.finishedAt,
    dedupRunId: options.dedupRunId,
    before,
    first,
    afterFirst,
    second,
    afterSecond,
    checks,
    ok,
  };

  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  if (!ok) {
    throw new Error("NoSQL migration smoke failed idempotency checks.");
  }
}

const entrypointArg = process.argv[1] || "";
if (entrypointArg.endsWith("migrateNoSqlSmoke.ts") || entrypointArg.endsWith("migrateNoSqlSmoke.js")) {
  main().catch((error) => {
    process.stderr.write(`migrate:nosql:smoke failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

