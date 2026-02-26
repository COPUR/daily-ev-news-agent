import { ArticleStatus } from "@prisma/client";
import type {
  ContentArticleCreateInput,
  ContentDedupRequestResult,
  ContentEnrichmentCandidate,
  ContentRawItemRecord,
  ContentSourceRecord,
} from "./types.js";

export interface ContentNormalizationPersistencePort {
  listRawItemsByRunId(runId: string): Promise<ContentRawItemRecord[]>;
  loadSource(sourceId: number): Promise<ContentSourceRecord | null>;
  createArticle(input: ContentArticleCreateInput): Promise<void>;
}

export interface ContentEnrichmentPersistencePort {
  listArticlesForEnrichment(runId: string, limit: number): Promise<ContentEnrichmentCandidate[]>;
  countArticlesStillMissingFullText(runId: string): Promise<number>;
}

export interface ContentEnricherPort {
  enrichArticle(articleId: number): Promise<void>;
}

export interface ContentStatusTransitionPersistencePort {
  loadArticleStatus(articleId: number): Promise<ArticleStatus | null>;
  persistArticleStatus(articleId: number, status: ArticleStatus): Promise<void>;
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
