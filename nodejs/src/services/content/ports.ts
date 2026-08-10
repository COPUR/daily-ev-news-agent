import type { ArticleStatus } from "../../domain/persistence.js";
import type {
  ContentArticleCreateInput,
  ContentDedupRequestResult,
  ContentEnrichmentCandidate,
  ContentRawItemRecord,
  ContentSourceRecord,
} from "./types.js";

export interface ContentNormalizationPersistencePort {
  listRawItemsByRunId(runId: string): Promise<ContentRawItemRecord[]>;
  loadSource(sourceId: string): Promise<ContentSourceRecord | null>;
  createArticle(input: ContentArticleCreateInput): Promise<void>;
}

export interface ContentEnrichmentPersistencePort {
  listArticlesForEnrichment(runId: string, limit: number): Promise<ContentEnrichmentCandidate[]>;
  countArticlesStillMissingEnrichment(runId: string): Promise<number>;
}

export interface ContentEnricherPort {
  enrichArticle(articleId: string): Promise<void>;
}

export interface ContentStatusTransitionPersistencePort {
  loadArticleStatus(articleId: string): Promise<ArticleStatus | null>;
  persistArticleStatus(articleId: string, status: ArticleStatus): Promise<void>;
}

export interface ContentDedupRunnerPort {
  runRecent(
    days: number,
    options?: {
      trigger?: "pipeline" | "api" | "manual";
    },
  ): Promise<{
    runId: string;
    status: "success" | "failed";
    duplicatesCount: number;
  }>;
}

export interface ContentDedupRequestPort {
  requestDedupRun(args: {
    runId: string;
    days: number;
    trigger: "pipeline" | "api" | "manual";
  }): Promise<ContentDedupRequestResult>;
}
