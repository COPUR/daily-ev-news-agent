import type { Article, ArticleStatus } from "@prisma/client";
import type { CitationReference, DailyPostGenerated, JsonRecord } from "../../types/domain.js";

export interface PublishingDailyPostRecord {
  id: number;
  headline: string;
  contentMarkdown: string;
  contentText: string;
  metadataJson: string | null;
}

export interface PublishingDedupClusterRecord {
  id: number;
  primaryArticleId: number | null;
}

export interface PublishingPersistencePort {
  findDailyPostByDate(postDate: string): Promise<PublishingDailyPostRecord | null>;
  deleteDailyPost(postId: number): Promise<void>;
  listDailyPostItems(postId: number): Promise<Array<{ articleId: number; position: number }>>;
  listArticlesByIds(articleIds: number[]): Promise<Article[]>;
  listArticlesWithinWindow(args: { startInclusive: Date; endExclusive: Date }): Promise<Article[]>;
  listDedupClusters(): Promise<PublishingDedupClusterRecord[]>;
  updateArticleRelevance(args: { articleId: number; relevanceScore: number }): Promise<void>;
  transitionArticleToSelected(args: { articleId: number; fromStatus: ArticleStatus }): Promise<void>;
  enrichArticle(articleId: number): Promise<void>;
  createDailyPost(args: {
    postDate: string;
    headline: string;
    contentMarkdown: string;
    contentText: string;
    generatedBy: string;
    metadataJson: string;
  }): Promise<{ id: number; headline: string; contentMarkdown: string; contentText: string }>;
  createDailyPostItem(args: { postId: number; articleId: number; position: number; rationale: string }): Promise<void>;
}

export interface PublishingDraftPort {
  upsertPipelineDraft(args: {
    runId: string;
    postDate: string;
    dailyPostId: number;
    outputLanguage: string;
    headline: string;
    contentMarkdown: string;
    contentText: string;
    selectedNews: JsonRecord[];
    citationCatalog?: CitationReference[];
  }): Promise<void>;
}

export interface PublishingRankingPort {
  scoreArticle(article: Article, clusterSize: number): number;
  selectTopArticles(
    articles: Article[],
    clusterSizes: Map<number, number>,
    minItems: number,
    maxItems: number,
    desiredItems: number,
    options?: { lookbackDays?: number; now?: Date },
  ): Article[];
}

export interface PublishingPostGenerationPort {
  generateDailyPost(articles: Article[], language: "en" | "tr"): Promise<DailyPostGenerated>;
}
