import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { migrateCpoSourcesToNoSql } from "./migrateCpoSourcesToNoSql.js";
import { migrateDedupSqlToNoSql } from "./migrateDedupSqlToNoSql.js";
import { prisma } from "../db/client.js";

type Options = {
  dryRun: boolean;
  skipCpo: boolean;
  skipDedup: boolean;
  dedupRunId: string;
  auditFile: string | null;
};

function parseArgs(argv: string[]): Options {
  let dryRun = false;
  let skipCpo = false;
  let skipDedup = false;
  let dedupRunId = "dedup_legacy_sql_bootstrap";
  let auditFile: string | null = null;
  for (const token of argv) {
    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }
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
    if (token.startsWith("--audit-file=")) {
      const value = token.slice("--audit-file=".length).trim();
      auditFile = value ? path.resolve(value) : null;
    }
  }
  return { dryRun, skipCpo, skipDedup, dedupRunId, auditFile };
}

function stringify(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function hashSummary(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function ensureParentDirectory(filePath: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

export async function runNoSqlMigration(options: Options): Promise<Record<string, unknown>> {
  const startedAt = new Date().toISOString();
  const output: Record<string, unknown> = {
    migrationId: `nosql_migration_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
    startedAt,
    dryRun: options.dryRun,
    dedupRunId: options.dedupRunId,
    auditFile: options.auditFile,
    steps: {},
  };

  if (!options.skipCpo) {
    output.steps = {
      ...(output.steps as Record<string, unknown>),
      cpoSources: await migrateCpoSourcesToNoSql({
        dryRun: options.dryRun,
      }),
    };
  }

  if (!options.skipDedup) {
    await prisma.$connect();
    try {
      output.steps = {
        ...(output.steps as Record<string, unknown>),
        dedupSql: await migrateDedupSqlToNoSql({
          dryRun: options.dryRun,
          runId: options.dedupRunId,
        }),
      };
    } finally {
      await prisma.$disconnect();
    }
  }

  output.finishedAt = new Date().toISOString();
  output.summaryHash = hashSummary({
    startedAt: output.startedAt,
    finishedAt: output.finishedAt,
    dryRun: output.dryRun,
    dedupRunId: output.dedupRunId,
    steps: output.steps,
  });

  if (options.auditFile) {
    ensureParentDirectory(options.auditFile);
    fs.writeFileSync(options.auditFile, stringify(output), "utf-8");
  }
  return output;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = await runNoSqlMigration(options);
  process.stdout.write(`${stringify(result)}\n`);
}

const entrypointArg = process.argv[1] || "";
if (entrypointArg.endsWith("migrateNoSqlData.ts") || entrypointArg.endsWith("migrateNoSqlData.js")) {
  main().catch((error) => {
    process.stderr.write(`migrate:nosql failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
