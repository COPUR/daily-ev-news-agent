import type { ArticleRecord, ArticleStatus } from "../../domain/persistence.js";
import type { CitationReference, DailyPostGenerated, JsonRecord } from "../../types/domain.js";

export interface PublishingDailyPostRecord {
  id: string;
  headline: string;
  contentMarkdown: string;
  contentText: string;
  metadata: Record<string, unknown> | null;
}

export interface PublishingDedupClusterRecord {
  id: string;
  primaryArticleId: string | null;
}

export interface PublishingPersistencePort {
  findDailyPostByDate(postDate: string): Promise<PublishingDailyPostRecord | null>;
  deleteDailyPost(postId: string): Promise<void>;
  listDailyPostItems(postId: string): Promise<Array<{ articleId: string; position: number }>>;
  listArticlesByIds(articleIds: string[]): Promise<ArticleRecord[]>;
  listArticlesWithinWindow(args: { startInclusive: Date; endExclusive: Date }): Promise<ArticleRecord[]>;
  listDedupClusters(): Promise<PublishingDedupClusterRecord[]>;
  updateArticleRelevance(args: { articleId: string; relevanceScore: number }): Promise<void>;
  transitionArticleToSelected(args: { articleId: string; fromStatus: ArticleStatus }): Promise<void>;
  enrichArticle(articleId: string): Promise<void>;
  createDailyPost(args: {
    postDate: string;
    headline: string;
    contentMarkdown: string;
    contentText: string;
    generatedBy: string;
    metadata: Record<string, unknown>;
  }): Promise<{ id: string; headline: string; contentMarkdown: string; contentText: string }>;
  createDailyPostItem(args: { postId: string; articleId: string; position: number; rationale: string }): Promise<void>;
}

export interface PublishingDraftPort {
  upsertPipelineDraft(args: {
    runId: string;
    postDate: string;
    dailyPostId: string;
    outputLanguage: string;
    headline: string;
    contentMarkdown: string;
    contentText: string;
    selectedNews: JsonRecord[];
    citationCatalog?: CitationReference[];
  }): Promise<void>;
}

export interface PublishingRankingPort {
  scoreArticle(article: ArticleRecord, clusterSize: number): number;
  selectTopArticles(
    articles: ArticleRecord[],
    clusterSizes: Map<string, number>,
    minItems: number,
    maxItems: number,
    desiredItems: number,
    options?: { lookbackDays?: number; now?: Date },
  ): ArticleRecord[];
}

export interface PublishingPostGenerationPort {
  generateDailyPost(articles: ArticleRecord[], language: "en" | "tr"): Promise<DailyPostGenerated>;
}

export type PublishingEditorialShadowArticle = {
  articleId: string;
  title: string;
  summary: string | null;
  fallbackText: string | null;
  url: string;
  topic: string;
  language: string;
};

export interface PublishingEditorialShadowPort {
  observe(args: {
    pipelineRunId: string;
    articles: PublishingEditorialShadowArticle[];
  }): Promise<void>;
}

export interface DailyPostQueryItem {
  position: number;
  [key: string]: unknown;
}

export interface DailyPostQueryView {
  id: string;
  _id?: undefined;
  items: DailyPostQueryItem[];
  [key: string]: unknown;
}

export interface PlatformOverviewStats {
  sources: number;
  articles: number;
  runs: number;
  duplicates: number;
}

export interface PublishingQueryPort {
  findLatestDailyPost(): Promise<Record<string, any> | null>;
  findDailyPostByDate(postDate: string): Promise<Record<string, any> | null>;
  countPlatformOverview(): Promise<PlatformOverviewStats>;
}
