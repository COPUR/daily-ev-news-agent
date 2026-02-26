import { ArticleStatus } from "@prisma/client";
import { prisma } from "../../db/client.js";
import { transitionArticleStatus } from "../content/application.js";
import { enrichArticle as enrichSingleArticle } from "../enrichment.js";
import type { PublishingPersistencePort } from "./ports.js";

export class PublishingPrismaAdapter implements PublishingPersistencePort {
  async findDailyPostByDate(postDate: string) {
    const row = await prisma.dailyPost.findUnique({
      where: { postDate },
      select: {
        id: true,
        headline: true,
        contentMarkdown: true,
        contentText: true,
        metadataJson: true,
      },
    });
    if (!row) return null;
    return {
      id: row.id,
      headline: row.headline,
      contentMarkdown: row.contentMarkdown,
      contentText: row.contentText,
      metadataJson: row.metadataJson,
    };
  }

  async deleteDailyPost(postId: number): Promise<void> {
    await prisma.dailyPost.delete({ where: { id: postId } });
  }

  async listDailyPostItems(postId: number): Promise<Array<{ articleId: number; position: number }>> {
    return prisma.dailyPostItem.findMany({
      where: { postId },
      orderBy: { position: "asc" },
      select: {
        articleId: true,
        position: true,
      },
    });
  }

  async listArticlesByIds(articleIds: number[]) {
    if (!articleIds.length) return [];
    return prisma.article.findMany({
      where: { id: { in: articleIds } },
    });
  }

  async listArticlesWithinWindow(args: { startInclusive: Date; endExclusive: Date }) {
    return prisma.article.findMany({
      where: {
        status: { not: ArticleStatus.ignored },
        publishedAt: {
          gte: args.startInclusive,
          lt: args.endExclusive,
        },
      },
      orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
    });
  }

  async listDedupClusters() {
    return prisma.dedupCluster.findMany({
      select: {
        id: true,
        primaryArticleId: true,
      },
    });
  }

  async updateArticleRelevance(args: { articleId: number; relevanceScore: number }): Promise<void> {
    await prisma.article.update({
      where: { id: args.articleId },
      data: { relevanceScore: args.relevanceScore },
    });
  }

  async transitionArticleToSelected(args: { articleId: number; fromStatus: ArticleStatus }): Promise<void> {
    await transitionArticleStatus({
      articleId: args.articleId,
      fromStatus: args.fromStatus,
      toStatus: ArticleStatus.selected,
      reason: "pipeline_post_generation_selected",
      persistence: {
        async loadArticleStatus(articleId) {
          const row = await prisma.article.findUnique({
            where: { id: articleId },
            select: { status: true },
          });
          return row?.status ?? null;
        },
        async persistArticleStatus(articleId, status) {
          await prisma.article.update({
            where: { id: articleId },
            data: { status },
          });
        },
      },
    });
  }

  async enrichArticle(articleId: number): Promise<void> {
    await enrichSingleArticle(articleId);
  }

  async createDailyPost(args: {
    postDate: string;
    headline: string;
    contentMarkdown: string;
    contentText: string;
    generatedBy: string;
    metadataJson: string;
  }) {
    const row = await prisma.dailyPost.create({
      data: {
        postDate: args.postDate,
        headline: args.headline,
        contentMarkdown: args.contentMarkdown,
        contentText: args.contentText,
        generatedBy: args.generatedBy,
        metadataJson: args.metadataJson,
      },
      select: {
        id: true,
        headline: true,
        contentMarkdown: true,
        contentText: true,
      },
    });
    return {
      id: row.id,
      headline: row.headline,
      contentMarkdown: row.contentMarkdown,
      contentText: row.contentText,
    };
  }

  async createDailyPostItem(args: { postId: number; articleId: number; position: number; rationale: string }): Promise<void> {
    await prisma.dailyPostItem.create({
      data: {
        postId: args.postId,
        articleId: args.articleId,
        position: args.position,
        rationale: args.rationale,
      },
    });
  }
}
