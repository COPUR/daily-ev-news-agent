import { ArticleStatus, type ArticleStatus as ArticleStatusValue } from "../../domain/persistence.js";
import { toArticleRecord } from "../../infrastructure/mongodb/mappers.js";
import { ArticleModel, DailyPostModel, DedupClusterModel } from "../../infrastructure/mongodb/models.js";
import { transitionArticleStatus } from "../content/application.js";
import { enrichArticle as enrichSingleArticle } from "../enrichment.js";
import type { PublishingPersistencePort } from "./ports.js";

export class PublishingMongooseAdapter implements PublishingPersistencePort {
  async findDailyPostByDate(postDate: string) {
    const row = await DailyPostModel.findOne({ postDate })
      .select({ headline: 1, contentMarkdown: 1, contentText: 1, metadata: 1 })
      .lean() as Record<string, unknown> | null;
    if (!row) return null;
    return {
      id: String(row._id),
      headline: String(row.headline),
      contentMarkdown: String(row.contentMarkdown),
      contentText: String(row.contentText),
      metadata: row.metadata && typeof row.metadata === "object" ? row.metadata as Record<string, unknown> : null,
    };
  }

  async deleteDailyPost(postId: string): Promise<void> {
    await DailyPostModel.deleteOne({ _id: postId });
  }

  async listDailyPostItems(postId: string): Promise<Array<{ articleId: string; position: number }>> {
    const row = await DailyPostModel.findById(postId).select({ items: 1 }).lean() as {
      items?: Array<{ articleId: unknown; position: number }>;
    } | null;
    return [...(row?.items ?? [])]
      .sort((left, right) => left.position - right.position)
      .map(({ articleId, position }) => ({ articleId: String(articleId), position: Number(position) }));
  }

  async listArticlesByIds(articleIds: string[]) {
    if (!articleIds.length) return [];
    const rows = await ArticleModel.find({ _id: { $in: articleIds } }).lean();
    return rows.map(toArticleRecord);
  }

  async listArticlesWithinWindow(args: { startInclusive: Date; endExclusive: Date }) {
    const rows = await ArticleModel.find({
      status: { $ne: ArticleStatus.ignored },
      publishedAt: { $gte: args.startInclusive, $lt: args.endExclusive },
    }).sort({ publishedAt: -1, _id: -1 }).lean();
    return rows.map(toArticleRecord);
  }

  async listDedupClusters() {
    const rows = await DedupClusterModel.find({})
      .select({ primaryArticleId: 1 })
      .lean() as Array<{ _id: unknown; primaryArticleId?: unknown | null }>;
    return rows.map((row) => ({ id: String(row._id), primaryArticleId: row.primaryArticleId == null ? null : String(row.primaryArticleId) }));
  }

  async updateArticleRelevance(args: { articleId: string; relevanceScore: number }): Promise<void> {
    await ArticleModel.updateOne({ _id: args.articleId }, { $set: { relevanceScore: args.relevanceScore } });
  }

  async transitionArticleToSelected(args: { articleId: string; fromStatus: ArticleStatusValue }): Promise<void> {
    await transitionArticleStatus({
      articleId: args.articleId,
      fromStatus: args.fromStatus,
      toStatus: ArticleStatus.selected,
      reason: "pipeline_post_generation_selected",
      persistence: {
        async loadArticleStatus(articleId) {
          const row = await ArticleModel.findById(articleId).select({ status: 1 }).lean() as { status?: ArticleStatusValue } | null;
          return row?.status ?? null;
        },
        async persistArticleStatus(articleId, status) {
          const result = await ArticleModel.updateOne({ _id: articleId }, { $set: { status } });
          if (result.matchedCount !== 1) throw new Error(`Article ${articleId} was not found.`);
        },
      },
    });
  }

  async enrichArticle(articleId: string): Promise<void> {
    await enrichSingleArticle(articleId);
  }

  async createDailyPost(args: {
    postDate: string;
    headline: string;
    contentMarkdown: string;
    contentText: string;
    generatedBy: string;
    metadata: Record<string, unknown>;
  }) {
    const row = await DailyPostModel.create({
      postDate: args.postDate,
      headline: args.headline,
      contentMarkdown: args.contentMarkdown,
      contentText: args.contentText,
      generatedBy: args.generatedBy,
      metadata: args.metadata,
      items: [],
    });
    return { id: String(row._id), headline: args.headline, contentMarkdown: args.contentMarkdown, contentText: args.contentText };
  }

  async createDailyPostItem(args: { postId: string; articleId: string; position: number; rationale: string }): Promise<void> {
    const result = await DailyPostModel.updateOne(
      { _id: args.postId, "items.position": { $ne: args.position }, "items.articleId": { $ne: args.articleId } },
      { $push: { items: { articleId: args.articleId, position: args.position, rationale: args.rationale } } },
    );
    if (result.matchedCount !== 1) throw new Error(`Daily post ${args.postId} does not exist or already contains the item/position.`);
  }
}
