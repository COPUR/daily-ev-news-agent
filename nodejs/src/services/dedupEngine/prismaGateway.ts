import { ArticleStatus, type PrismaClient } from "@prisma/client";
import type { Candidate, Cluster } from "./domain.js";
import type { DedupArticleGateway } from "./ports.js";
import type { DedupRawArticle } from "./types.js";
import { assertArticleStatusTransition } from "../content/invariants.js";

export class PrismaDedupArticleGateway implements DedupArticleGateway {
  constructor(private readonly prisma: PrismaClient) {}

  async listRawArticlesSince(cutoff: Date): Promise<DedupRawArticle[]> {
    const rows = await this.prisma.article.findMany({
      where: {
        createdAt: { gte: cutoff },
        status: { not: ArticleStatus.ignored },
      },
      orderBy: [{ publishedAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        normalizedUrl: true,
        title: true,
        fullText: true,
        summary: true,
        publishedAt: true,
      },
    });

    return rows.map((row) => ({
      id: row.id,
      normalizedUrl: row.normalizedUrl,
      title: row.title,
      content: row.fullText || row.summary || row.title,
      publishedAt: row.publishedAt,
    }));
  }

  async persistClusters(args: {
    cutoff: Date;
    candidates: Candidate[];
    clusters: Cluster[];
  }): Promise<{ duplicatesCount: number }> {
    const { cutoff, candidates, clusters } = args;
    const candidateMap = new Map(candidates.map((item) => [item.id, item]));
    const articleIds = candidates.map((item) => item.id);

    if (!articleIds.length) {
      return { duplicatesCount: 0 };
    }

    const resetResult = await this.prisma.article.updateMany({
      where: {
        id: { in: articleIds },
        status: { in: [ArticleStatus.new, ArticleStatus.duplicate, ArticleStatus.selected] },
      },
      data: {
        clusterId: null,
        status: ArticleStatus.new,
      },
    });
    if (resetResult.count !== articleIds.length) {
      throw new Error(
        `Content status transition invariant failed in dedup reset: expected=${articleIds.length}, updated=${resetResult.count}`,
      );
    }

    await this.prisma.dedupCluster.deleteMany({
      where: { createdAt: { gte: cutoff } },
    });

    let duplicates = 0;

    for (const cluster of clusters) {
      const clusterRow = await this.prisma.dedupCluster.create({
        data: {
          primaryArticleId: cluster.primaryId,
          methodSummary: [...new Set(cluster.reasons)].join(", "),
        },
      });

      for (const articleId of cluster.members) {
        const candidate = candidateMap.get(articleId);
        if (!candidate) continue;
        const status = articleId === cluster.primaryId ? ArticleStatus.new : ArticleStatus.duplicate;
        assertArticleStatusTransition({
          from: ArticleStatus.new,
          to: status,
          articleId,
          reason: "dedup_cluster_persist",
        });
        if (status === ArticleStatus.duplicate) {
          duplicates += 1;
        }
        await this.prisma.article.update({
          where: { id: articleId },
          data: {
            clusterId: clusterRow.id,
            status,
            simhashValue: candidate.simhash.toString(16).padStart(16, "0"),
            contentFingerprint: candidate.simhash.toString(),
            embedding: Buffer.from(Float32Array.from(candidate.embedding).buffer),
          },
        });
      }
    }

    return {
      duplicatesCount: duplicates,
    };
  }
}
