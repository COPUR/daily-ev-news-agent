import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const TEMP_DIRS: string[] = [];

const ENV_KEYS = [
  "DATABASE_URL",
  "CPO_PRICING_NOSQL_PATH",
  "DEDUP_ENGINE_NOSQL_PATH",
  "NEWSLETTER_NOSQL_PATH",
  "EVENTING_NOSQL_PATH",
];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function resetMigrationEnv() {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
}

async function withIsolatedModuleState<T>(fn: () => Promise<T>): Promise<T> {
  vi.resetModules();
  return fn();
}

afterEach(async () => {
  resetMigrationEnv();
  vi.restoreAllMocks();
  while (TEMP_DIRS.length) {
    const dir = TEMP_DIRS.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("NoSQL migration scripts", () => {
  it("migrates CPO source seeds idempotently across re-runs", async () => {
    const dir = makeTempDir("nosql-migration-cpo-");
    process.env.CPO_PRICING_NOSQL_PATH = path.join(dir, "cpo_pricing_engine.json");

    await withIsolatedModuleState(async () => {
      const { migrateCpoSourcesToNoSql } = await import("../src/scripts/migrateCpoSourcesToNoSql.js");
      const first = await migrateCpoSourcesToNoSql({ dryRun: false });
      const second = await migrateCpoSourcesToNoSql({ dryRun: false });

      expect(first.seededCount).toBeGreaterThan(0);
      expect(second.createdCount).toBe(0);
      expect(second.updatedCount).toBe(0);
      expect(second.beforeSourceConfigCount).toBe(first.afterSourceConfigCount);
      expect(second.afterSourceConfigCount).toBe(first.afterSourceConfigCount);
    });
  });

  it("migrates dedup SQL rows into NoSQL idempotently for the same runId", async () => {
    const dir = makeTempDir("nosql-migration-dedup-");
    const dbPath = path.join(dir, "test.db");
    const dedupPath = path.join(dir, "dedup_engine.json");
    const fixtureDb = path.resolve(process.cwd(), "tests", "fixtures", "ev_news_schema.db");
    fs.copyFileSync(fixtureDb, dbPath);

    process.env.DATABASE_URL = `file:${dbPath}`;
    process.env.DEDUP_ENGINE_NOSQL_PATH = dedupPath;

    await withIsolatedModuleState(async () => {
      const { prisma } = await import("../src/db/client.js");
      const { migrateDedupSqlToNoSql } = await import("../src/scripts/migrateDedupSqlToNoSql.js");
      const { DedupEngineNoSqlRepository } = await import("../src/services/dedupEngine/repository.js");

      await prisma.$connect();
      try {
        const source = await prisma.source.create({
          data: {
            sourceType: "rss",
            name: "migration-test-source",
            enabled: true,
            priority: 1,
            pollingMinutes: 60,
            configJson: "{}",
          },
        });
        await prisma.article.create({
          data: {
            sourceId: source.id,
            title: "Article A",
            url: "https://example.com/a",
            normalizedUrl: "https://example.com/a",
            summary: "Summary A",
            status: "new",
          },
        });
        await prisma.article.create({
          data: {
            sourceId: source.id,
            title: "Article B",
            url: "https://example.com/b",
            normalizedUrl: "https://example.com/b",
            summary: "Summary B",
            status: "duplicate",
          },
        });

        const runId = "dedup_legacy_sql_bootstrap_test";
        const first = await migrateDedupSqlToNoSql({ dryRun: false, runId });
        const second = await migrateDedupSqlToNoSql({ dryRun: false, runId });
        const repository = new DedupEngineNoSqlRepository();
        const stats = repository.getStats();

        expect(first.skipped).toBe(false);
        expect(second.skipped).toBe(false);
        expect(first.articleCount).toBe(2);
        expect(second.articleCount).toBe(2);
        expect(first.candidateCount).toBe(second.candidateCount);
        expect(first.clusterCount).toBe(second.clusterCount);
        expect(stats.runCount).toBe(1);
      } finally {
        await prisma.$disconnect();
      }
    });
  });

  it("writes auditable migration summary file with hash", async () => {
    const dir = makeTempDir("nosql-migration-audit-");
    process.env.CPO_PRICING_NOSQL_PATH = path.join(dir, "cpo_pricing_engine.json");
    process.env.DEDUP_ENGINE_NOSQL_PATH = path.join(dir, "dedup_engine.json");
    const auditFile = path.join(dir, "audit", "migration_summary.json");

    await withIsolatedModuleState(async () => {
      const { runNoSqlMigration } = await import("../src/scripts/migrateNoSqlData.js");
      const summary = await runNoSqlMigration({
        dryRun: true,
        skipCpo: false,
        skipDedup: true,
        dedupRunId: "dedup_legacy_sql_bootstrap",
        auditFile,
      });

      expect(String(summary.summaryHash || "")).toMatch(/^[a-f0-9]{64}$/);
      expect(fs.existsSync(auditFile)).toBe(true);
      const saved = JSON.parse(fs.readFileSync(auditFile, "utf-8"));
      expect(saved.summaryHash).toBe(summary.summaryHash);
      expect(saved.steps?.cpoSources).toBeTruthy();
    });
  });
});
