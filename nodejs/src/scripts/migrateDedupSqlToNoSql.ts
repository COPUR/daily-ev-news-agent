import type { ArticleStatus } from "@prisma/client";
import { prisma } from "../db/client.js";
import { DedupEngineNoSqlRepository } from "../services/dedupEngine/repository.js";
import { buildCandidatesFromRawArticles, type Cluster } from "../services/dedupEngine/domain.js";

type Options = {
  dryRun: boolean;
  runId: string;
};

type RawArticleRow = {
  id: number;
  normalizedUrl: string;
  title: string;
  fullText: string | null;
  summary: string | null;
  publishedAt: Date | null;
  createdAt: Date;
  status: ArticleStatus;
  clusterId: number | null;
};

function parseArgs(argv: string[]): Options {
  let dryRun = false;
  let runId = "dedup_legacy_sql_bootstrap";
  for (const token of argv) {
    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (token.startsWith("--run-id=")) {
      const value = token.slice("--run-id=".length).trim();
      if (value) runId = value;
      continue;
    }
  }
  return { dryRun, runId };
}

function uniqueSortedNumbers(values: number[]): number[] {
  return [...new Set((Array.isArray(values) ? values : []).map((item) => Number(item)).filter((item) => Number.isFinite(item)))]
    .sort((a, b) => a - b);
}

function createClustersFromSql(rows: RawArticleRow[]): Cluster[] {
  const byCluster = new Map<number, RawArticleRow[]>();
  const assignedArticleIds = new Set<number>();
  for (const row of rows) {
    if (row.clusterId === null) continue;
    const list = byCluster.get(row.clusterId) || [];
    list.push(row);
    byCluster.set(row.clusterId, list);
    assignedArticleIds.add(row.id);
  }

  const clusters: Cluster[] = [];
  const clusterIds = [...byCluster.keys()].sort((a, b) => a - b);
  for (const clusterId of clusterIds) {
    const members = byCluster.get(clusterId) || [];
    const memberIds = uniqueSortedNumbers(members.map((item) => item.id));
    if (!memberIds.length) continue;
    const primaryRow = members.find((item) => item.status !== "duplicate") || members[0];
    const primaryId = Number(primaryRow.id);
    const reasons: string[] = [];
    if (members.some((item) => item.normalizedUrl)) reasons.push("url");
    reasons.push("legacy_sql");
    clusters.push({
      primaryId,
      members: memberIds,
      reasons,
    });
  }

  for (const row of rows) {
    if (assignedArticleIds.has(row.id)) continue;
    clusters.push({
      primaryId: row.id,
      members: [row.id],
      reasons: ["single"],
    });
  }

  return clusters.sort((a, b) => a.primaryId - b.primaryId);
}

function stringify(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export async function migrateDedupSqlToNoSql(options: Options): Promise<{
  dryRun: boolean;
  storagePath: string;
  runId: string;
  articleCount: number;
  candidateCount: number;
  clusterCount: number;
  duplicatesCount: number;
  skipped: boolean;
  reason: string | null;
}> {
  const repository = new DedupEngineNoSqlRepository();
  const rows = await prisma.article.findMany({
    where: {
      status: { not: "ignored" },
    },
    orderBy: [{ id: "asc" }],
    select: {
      id: true,
      normalizedUrl: true,
      title: true,
      fullText: true,
      summary: true,
      publishedAt: true,
      createdAt: true,
      status: true,
      clusterId: true,
    },
  });

  if (!rows.length) {
    return {
      dryRun: options.dryRun,
      storagePath: repository.getStoragePath(),
      runId: options.runId,
      articleCount: 0,
      candidateCount: 0,
      clusterCount: 0,
      duplicatesCount: 0,
      skipped: true,
      reason: "sql_source_empty",
    };
  }

  const rawArticles = rows.map((item) => ({
    id: item.id,
    normalizedUrl: item.normalizedUrl,
    title: item.title,
    content: item.fullText || item.summary || item.title,
    publishedAt: item.publishedAt,
  }));
  const candidates = buildCandidatesFromRawArticles(rawArticles);
  const clusters = createClustersFromSql(rows);
  const duplicatesCount = rows.filter((item) => item.status === "duplicate").length;
  const createdTimes = rows.map((item) => item.createdAt.getTime()).filter((item) => Number.isFinite(item));
  const earliest = createdTimes.length ? new Date(Math.min(...createdTimes)).toISOString() : new Date().toISOString();
  const startedAt = new Date().toISOString();
  const finishedAt = new Date().toISOString();

  if (!options.dryRun) {
    repository.persistRun({
      summary: {
        runId: options.runId,
        status: "success",
        trigger: "manual",
        days: 30,
        cutoffIso: earliest,
        startedAt,
        finishedAt,
        candidateCount: candidates.length,
        clusterCount: clusters.length,
        duplicatesCount,
        error: null,
      },
      candidates,
      clusters,
      events: [
        {
          id: `${options.runId}_event_01`,
          eventId: `${options.runId}_event_01`,
          topic: "dedup.run.completed",
          aggregateId: options.runId,
          correlationId: options.runId,
          version: 1,
          payload: {
            runId: options.runId,
            migration: "sql_to_nosql",
            candidateCount: candidates.length,
            clusterCount: clusters.length,
            duplicatesCount,
          },
          occurredAt: finishedAt,
          publishedAt: finishedAt,
        },
      ],
    });
  }

  return {
    dryRun: options.dryRun,
    storagePath: repository.getStoragePath(),
    runId: options.runId,
    articleCount: rows.length,
    candidateCount: candidates.length,
    clusterCount: clusters.length,
    duplicatesCount,
    skipped: false,
    reason: null,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  await prisma.$connect();
  try {
    const result = await migrateDedupSqlToNoSql(options);
    process.stdout.write(`${stringify(result)}\n`);
  } finally {
    await prisma.$disconnect();
  }
}

const entrypointArg = process.argv[1] || "";
if (entrypointArg.endsWith("migrateDedupSqlToNoSql.ts") || entrypointArg.endsWith("migrateDedupSqlToNoSql.js")) {
  main().catch((error) => {
    process.stderr.write(`migrate:dedup-sql failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

