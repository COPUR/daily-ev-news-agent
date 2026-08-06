import { ArticleStatus } from "../../domain/persistence.js";
import { withMongoTransaction } from "../../infrastructure/mongodb/connection.js";
import { ArticleModel, DedupClusterModel } from "../../infrastructure/mongodb/models.js";
import { assertArticleStatusTransition } from "../content/invariants.js";
import type { Candidate, Cluster } from "./domain.js";
import type { DedupArticleGateway } from "./ports.js";
import type { DedupRawArticle } from "./types.js";

export class MongooseDedupArticleGateway implements DedupArticleGateway {
  async listRawArticlesSince(cutoff: Date): Promise<DedupRawArticle[]> {
    const rows = await ArticleModel.find({ createdAt: { $gte: cutoff }, status: { $ne: ArticleStatus.ignored } })
      .sort({ publishedAt: 1, _id: 1 })
      .select({ normalizedUrl: 1, title: 1, fullText: 1, summary: 1, publishedAt: 1 })
      .lean() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row._id), normalizedUrl: String(row.normalizedUrl), title: String(row.title),
      content: String(row.fullText || row.summary || row.title), publishedAt: row.publishedAt instanceof Date ? row.publishedAt : null,
    }));
  }

  async persistClusters(args: { runId: string; cutoff: Date; candidates: Candidate[]; clusters: Cluster[] }): Promise<{ duplicatesCount: number }> {
    const articleIds = args.candidates.map((candidate) => candidate.id);
    if (!articleIds.length) return { duplicatesCount: 0 };
    const candidateMap = new Map(args.candidates.map((candidate) => [candidate.id, candidate]));

    return withMongoTransaction(async (session) => {
      const reset = await ArticleModel.updateMany(
        { _id: { $in: articleIds }, status: { $in: [ArticleStatus.new, ArticleStatus.duplicate, ArticleStatus.selected] } },
        { $set: { clusterId: null, status: ArticleStatus.new } }, { session },
      );
      if (reset.matchedCount !== articleIds.length) {
        throw new Error(`Content status transition invariant failed in dedup reset: expected=${articleIds.length}, matched=${reset.matchedCount}`);
      }
      await DedupClusterModel.deleteMany({ runId: args.runId }, { session });
      let duplicatesCount = 0;

      for (const cluster of args.clusters) {
        const [clusterRow] = await DedupClusterModel.create([{
          runId: args.runId, primaryArticleId: cluster.primaryId, memberArticleIds: cluster.members,
          methodSummary: [...new Set(cluster.reasons)].join(", "),
        }], { session });
        const clusterId = String(clusterRow._id);
        const writes = cluster.members.flatMap((articleId) => {
          const candidate = candidateMap.get(articleId);
          if (!candidate) return [];
          const status = articleId === cluster.primaryId ? ArticleStatus.new : ArticleStatus.duplicate;
          assertArticleStatusTransition({ from: ArticleStatus.new, to: status, articleId, reason: "dedup_cluster_persist" });
          if (status === ArticleStatus.duplicate) duplicatesCount += 1;
          return [{ updateOne: {
            filter: { _id: articleId, status: ArticleStatus.new },
            update: { $set: { clusterId, status, simhashValue: candidate.simhash.toString(16).padStart(16, "0"),
              contentFingerprint: candidate.simhash.toString(), embedding: candidate.embedding } },
          } }];
        });
        if (writes.length) {
          const result = await ArticleModel.bulkWrite(writes, { session, ordered: true });
          if (result.matchedCount !== writes.length) throw new Error(`Dedup cluster ${clusterId} changed concurrently.`);
        }
      }
      return { duplicatesCount };
    });
  }
}
