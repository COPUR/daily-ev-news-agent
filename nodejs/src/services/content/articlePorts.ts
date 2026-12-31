import type { ArticleStatus, SortOrder, Topic } from "../../domain/persistence.js";

export interface ArticlesPageRepositoryQuery {
  topic?: Topic;
  status?: ArticleStatus;
  hideDuplicates: boolean;
  searchRegex: RegExp | null;
  sourceId?: string;
  trendPacks?: string[];
  is2026Trend?: boolean;
  jargonMin?: number;
  jargonMax?: number;
  publishedWindow: { startInclusive: Date; endExclusive: Date } | null;
  limit: number;
  offset: number;
  sortBy: string;
  sortDir: SortOrder;
}

export interface ArticleVariantsPageRepositoryQuery {
  language?: string;
  articleId?: string;
  searchRegex: RegExp | null;
  limit: number;
  offset: number;
  sortBy: string;
  sortDir: SortOrder;
}

export interface ContentArticleRepositoryPort {
  listArticlesPage(query: ArticlesPageRepositoryQuery): Promise<{
    rows: Array<Record<string, any>>;
    total: number;
  }>;
  loadArticleDetailBundle(articleId: string): Promise<{
    article: Record<string, any>;
    source: Record<string, any> | null;
    rawItem: Record<string, any> | null;
    cluster: Record<string, any> | null;
  } | null>;
  articleExists(articleId: string): Promise<boolean>;
  listPendingEnrichmentIds(windowStart: Date, windowEndExclusive: Date, limit: number): Promise<string[]>;
  countEnrichmentProgress(ids: string[]): Promise<{ filled: number; factsFilled: number }>;
  loadArticleStatus(articleId: string): Promise<ArticleStatus | null>;
  compareAndSetArticleStatus(
    articleId: string,
    expectedStatus: ArticleStatus,
    nextStatus: ArticleStatus,
  ): Promise<boolean>;
  findArticleSummaryById(articleId: string): Promise<Record<string, any> | null>;
  listArticleVariantsPage(query: ArticleVariantsPageRepositoryQuery): Promise<{
    items: Array<{ variant: Record<string, any>; article: Record<string, any> }>;
    total: number;
  }>;
  findArticleVariantDetail(variantId: string): Promise<{
    article: Record<string, any>;
    variant: Record<string, any>;
    source: Record<string, any> | null;
  } | null>;
}
