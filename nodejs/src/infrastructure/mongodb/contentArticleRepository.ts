import mongoose from "mongoose";
import { ArticleStatus, type ArticleStatus as ArticleStatusValue } from "../../domain/persistence.js";
import type {
  ArticlesPageRepositoryQuery,
  ArticleVariantsPageRepositoryQuery,
  ContentArticleRepositoryPort,
} from "../../services/content/articlePorts.js";
import { pendingArticleEnrichmentFilter } from "./articleEnrichmentQuery.js";
import { ArticleModel, DedupClusterModel, RawItemModel, SourceModel } from "./models.js";

export class MongoContentArticleRepository implements ContentArticleRepositoryPort {
  async listArticlesPage(query: ArticlesPageRepositoryQuery): Promise<{
    rows: Array<Record<string, any>>;
    total: number;
  }> {
    const filter: Record<string, any> = {};
    if (query.topic) filter.topic = query.topic;
    if (query.status) filter.status = query.status;
    else if (query.hideDuplicates) filter.status = { $ne: ArticleStatus.duplicate };
    if (query.searchRegex) filter.$or = [{ title: query.searchRegex }, { url: query.searchRegex }];
    if (query.sourceId && mongoose.isValidObjectId(query.sourceId)) filter.sourceId = query.sourceId;
    if (query.trendPacks && query.trendPacks.length > 0) {
      filter.trendPack = query.trendPacks.length === 1 ? query.trendPacks[0] : { $in: query.trendPacks };
    }
    if (query.is2026Trend !== undefined) filter.is2026Trend = query.is2026Trend;
    const jargon: Record<string, number> = {};
    if (query.jargonMin !== undefined) jargon.$gte = query.jargonMin;
    if (query.jargonMax !== undefined) jargon.$lte = query.jargonMax;
    if (Object.keys(jargon).length) filter.jargonScore = jargon;
    if (query.publishedWindow) {
      filter.publishedAt = {
        $gte: query.publishedWindow.startInclusive,
        $lt: query.publishedWindow.endExclusive,
      };
    }

    const direction = query.sortDir === "asc" ? 1 : -1;
    const sort: Record<string, 1 | -1> = query.sortBy === "publishedAt"
      ? { publishedAt: direction, _id: direction }
      : query.sortBy === "jargonScore"
        ? { jargonScore: direction, publishedAt: -1, _id: -1 }
        : query.sortBy === "is2026Trend"
          ? { is2026Trend: direction, jargonScore: -1, publishedAt: -1, _id: -1 }
          : query.sortBy === "id"
            ? { _id: direction }
            : { createdAt: direction, _id: direction };

    const [rows, total] = await Promise.all([
      ArticleModel.find(filter)
        .sort(sort)
        .skip(query.offset)
        .limit(query.limit)
        .select({ embedding: 0, variants: 0, relatedLinks: 0 })
        .lean() as Promise<Array<Record<string, any>>>,
      ArticleModel.countDocuments(filter),
    ]);
    return { rows, total };
  }

  async loadArticleDetailBundle(articleId: string): Promise<{
    article: Record<string, any>;
    source: Record<string, any> | null;
    rawItem: Record<string, any> | null;
    cluster: Record<string, any> | null;
  } | null> {
    if (!mongoose.isValidObjectId(articleId)) return null;
    const article = await ArticleModel.findById(articleId).lean() as Record<string, any> | null;
    if (!article) return null;
    const [source, rawItem, cluster] = await Promise.all([
      SourceModel.findById(article.sourceId).lean() as Promise<Record<string, any> | null>,
      article.rawItemId == null ? null : RawItemModel.findById(article.rawItemId).lean() as Promise<Record<string, any> | null>,
      article.clusterId == null
        ? null
        : DedupClusterModel.findById(article.clusterId).select({ primaryArticleId: 1, memberArticleIds: 1 }).lean() as Promise<Record<string, any> | null>,
    ]);
    return { article, source, rawItem, cluster };
  }

  async articleExists(articleId: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(articleId)) return false;
    return Boolean(await ArticleModel.exists({ _id: articleId }));
  }

  async listPendingEnrichmentIds(windowStart: Date, windowEndExclusive: Date, limit: number): Promise<string[]> {
    const candidates = await ArticleModel.find(pendingArticleEnrichmentFilter({
      publishedAt: { $gte: windowStart, $lt: windowEndExclusive },
    }))
      .sort({ publishedAt: -1, _id: -1 })
      .limit(limit)
      .select({ _id: 1 })
      .lean() as Array<{ _id: unknown }>;
    return candidates.map((article) => String(article._id));
  }

  async countEnrichmentProgress(ids: string[]): Promise<{ filled: number; factsFilled: number }> {
    if (!ids.length) return { filled: 0, factsFilled: 0 };
    const [filled, factsFilled] = await Promise.all([
      ArticleModel.countDocuments({ _id: { $in: ids }, fullText: { $ne: null } }),
      ArticleModel.countDocuments({ _id: { $in: ids }, extractedFacts: { $ne: null } }),
    ]);
    return { filled, factsFilled };
  }

  async loadArticleStatus(articleId: string): Promise<ArticleStatusValue | null> {
    if (!mongoose.isValidObjectId(articleId)) return null;
    const current = await ArticleModel.findById(articleId).select({ status: 1 }).lean() as { status?: ArticleStatusValue } | null;
    return current?.status ?? null;
  }

  async compareAndSetArticleStatus(
    articleId: string,
    expectedStatus: ArticleStatusValue,
    nextStatus: ArticleStatusValue,
  ): Promise<boolean> {
    const changed = await ArticleModel.updateOne(
      { _id: articleId, status: expectedStatus },
      { $set: { status: nextStatus } },
    );
    return changed.matchedCount === 1;
  }

  async findArticleSummaryById(articleId: string): Promise<Record<string, any> | null> {
    if (!mongoose.isValidObjectId(articleId)) return null;
    return ArticleModel.findById(articleId)
      .select({ embedding: 0, variants: 0, relatedLinks: 0 })
      .lean() as Promise<Record<string, any> | null>;
  }

  async listArticleVariantsPage(query: ArticleVariantsPageRepositoryQuery): Promise<{
    items: Array<{ variant: Record<string, any>; article: Record<string, any> }>;
    total: number;
  }> {
    const variantMatch: Record<string, any> = {};
    if (query.language) variantMatch["variants.language"] = query.language;
    if (query.articleId && mongoose.isValidObjectId(query.articleId)) {
      variantMatch._id = new mongoose.Types.ObjectId(query.articleId);
    }
    if (query.searchRegex) {
      variantMatch.$or = [{ "variants.title": query.searchRegex }, { "variants.summary": query.searchRegex }];
    }
    const direction = query.sortDir === "asc" ? 1 : -1;
    const sortField = query.sortBy === "articlePublishedAt" ? "publishedAt" : `variants.${query.sortBy}`;
    const pipeline: any[] = [
      { $unwind: "$variants" },
      { $match: variantMatch },
      { $sort: { [sortField]: direction, "variants.id": 1 } },
      {
        $facet: {
          items: [
            { $skip: query.offset },
            { $limit: query.limit },
            {
              $project: {
                _id: 0,
                variant: "$variants",
                article: {
                  id: { $toString: "$_id" },
                  title: "$title",
                  url: "$url",
                  topic: "$topic",
                  publishedAt: "$publishedAt",
                },
              },
            },
          ],
          total: [{ $count: "count" }],
        },
      },
    ];
    const [result] = await ArticleModel.aggregate<any>(pipeline);
    return {
      items: result?.items ?? [],
      total: Number(result?.total?.[0]?.count || 0),
    };
  }

  async findArticleVariantDetail(variantId: string): Promise<{
    article: Record<string, any>;
    variant: Record<string, any>;
    source: Record<string, any> | null;
  } | null> {
    const article = await ArticleModel.findOne({ "variants.id": variantId }).lean() as Record<string, any> | null;
    if (!article) return null;
    const variant = (Array.isArray(article.variants) ? article.variants : []).find((item: any) => item.id === variantId);
    if (!variant) return null;
    const source = await SourceModel.findById(article.sourceId).lean() as Record<string, any> | null;
    return { article, variant, source };
  }
}
