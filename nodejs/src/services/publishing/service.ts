import type { ArticleRecord } from "../../domain/persistence.js";
import type { CitationReference, JsonRecord } from "../../types/domain.js";
import { ingestionWindowBoundsUtc } from "../newsDatePolicy.js";
import type {
  PublishingDraftPort,
  PublishingEditorialShadowPort,
  PublishingPersistencePort,
  PublishingPostGenerationPort,
  PublishingRankingPort,
} from "./ports.js";
import type { RunPublishingInput, RunPublishingResult } from "./types.js";
import { logPublishingShadowObservationFailure } from "./observability.js";

function normalizeText(value: unknown): string {
  return String(value ?? "").trim();
}

function parseCitationCatalog(value: unknown): CitationReference[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item, idx) => {
      const record = item && typeof item === "object" && !Array.isArray(item)
        ? (item as Record<string, unknown>)
        : {};
      return {
        citation_id: normalizeText(record.citation_id) || `A${idx + 1}`,
        article_id: normalizeText(record.article_id),
        url: normalizeText(record.url),
        title: normalizeText(record.title),
      };
    })
    .filter((item) => item.article_id && item.url && item.title);
}

function buildCitationCatalogFromArticles(items: ArticleRecord[]): CitationReference[] {
  return items.map((item, idx) => ({
    citation_id: `A${idx + 1}`,
    article_id: item.id,
    url: item.url,
    title: item.title,
  }));
}

function serializeSelectedNews(items: ArticleRecord[], citationCatalog: CitationReference[]): JsonRecord[] {
  const citationByArticleId = new Map<string, string>(citationCatalog.map((item) => [item.article_id, item.citation_id]));
  return items.map((item) => ({
    article_id: item.id,
    citation_id: citationByArticleId.get(item.id) ?? null,
    title: item.title,
    url: item.url,
    summary: item.summary || item.fullText || "",
    topic: item.topic,
    language: item.language,
    published_at: item.publishedAt?.toISOString() ?? null,
  }));
}

function toValidDate(value: Date | undefined): Date {
  if (value && !Number.isNaN(value.getTime())) {
    return value;
  }
  return new Date();
}

export class PublishingApplicationService {
  constructor(
    private readonly persistence: PublishingPersistencePort,
    private readonly ranking: PublishingRankingPort,
    private readonly postGenerator: PublishingPostGenerationPort,
    private readonly draftWriter: PublishingDraftPort,
    private readonly editorialShadow?: PublishingEditorialShadowPort,
  ) {}

  private async observeEditorialShadow(args: { pipelineRunId: string; articles: ArticleRecord[] }): Promise<void> {
    if (!this.editorialShadow || !args.articles.length) return;
    try {
      await this.editorialShadow.observe({
        pipelineRunId: args.pipelineRunId,
        articles: args.articles.map((article) => ({
          articleId: article.id,
          title: article.title,
          summary: article.summary ?? null,
          fallbackText: article.fullText ?? null,
          url: article.url,
          topic: article.topic,
          language: article.language,
        })),
      });
    } catch (error) {
      logPublishingShadowObservationFailure({
        pipelineRunId: args.pipelineRunId,
        errorType: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  private async resolveOrderedArticles(articleIds: string[]): Promise<ArticleRecord[]> {
    if (!articleIds.length) return [];
    const dedupedIds = [...new Set(articleIds)].filter(Boolean);
    const rows = await this.persistence.listArticlesByIds(dedupedIds);
    const byId = new Map(rows.map((item) => [item.id, item]));
    return articleIds
      .map((id) => byId.get(id))
      .filter((item): item is ArticleRecord => Boolean(item));
  }

  private async enrichSelectedArticles(articleIds: string[], maxConcurrency: number): Promise<void> {
    if (!articleIds.length) return;
    const concurrency = Math.max(1, Math.min(maxConcurrency, articleIds.length));
    let cursor = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= articleIds.length) return;
        try {
          await this.persistence.enrichArticle(articleIds[idx]);
        } catch {
          // Best-effort enrichment for post generation.
        }
      }
    });
    await Promise.all(workers);
  }

  async runDailyPublishing(args: RunPublishingInput): Promise<RunPublishingResult> {
    const now = toValidDate(args.now);
    const postDate = now.toISOString().slice(0, 10);
    const outputLanguage: "en" | "tr" = args.outputLanguage === "tr" ? "tr" : "en";

    let existingPost = await this.persistence.findDailyPostByDate(postDate);

    if (existingPost && !args.forcePost) {
      const existingMetadata = existingPost.metadata ?? {};
      const existingLanguage = normalizeText(existingMetadata.output_language).toLowerCase();
      if (existingLanguage && existingLanguage !== outputLanguage) {
        await this.persistence.deleteDailyPost(existingPost.id);
        existingPost = null;
      } else {
        const existingItems = await this.persistence.listDailyPostItems(existingPost.id);
        const articleIds = existingItems.map((item) => item.articleId);
        const selected = await this.resolveOrderedArticles(articleIds);

        const fallbackCatalog = buildCitationCatalogFromArticles(selected);
        const existingCatalog = parseCitationCatalog(existingMetadata.citation_catalog);
        const citationCatalog = existingCatalog.length ? existingCatalog : fallbackCatalog;

        await this.draftWriter.upsertPipelineDraft({
          runId: args.runId,
          postDate,
          dailyPostId: existingPost.id,
          outputLanguage,
          headline: existingPost.headline,
          contentMarkdown: existingPost.contentMarkdown,
          contentText: existingPost.contentText,
          selectedNews: serializeSelectedNews(selected, citationCatalog),
          citationCatalog,
        });

        return {
          selectedCount: selected.length,
          selectedArticleIds: selected.map((item) => item.id),
          generatedPostId: existingPost.id,
          reusedExistingPost: true,
          outputLanguage,
        };
      }
    }

    if (existingPost && args.forcePost) {
      await this.persistence.deleteDailyPost(existingPost.id);
      existingPost = null;
    }

    const windowBounds = ingestionWindowBoundsUtc(now, args.lookbackDays);
    const articles = await this.persistence.listArticlesWithinWindow({
      startInclusive: windowBounds.startInclusive,
      endExclusive: windowBounds.endExclusive,
    });

    const clusters = await this.persistence.listDedupClusters();
    const clusterPrimary = new Map<string, string | null>(clusters.map((cluster) => [cluster.id, cluster.primaryArticleId]));
    const clusterSizes = new Map<string, number>();

    for (const article of articles) {
      if (!article.clusterId) {
        clusterSizes.set(article.id, 1);
      } else {
        clusterSizes.set(article.clusterId, (clusterSizes.get(article.clusterId) ?? 0) + 1);
      }
    }

    const primaryArticles = articles.filter((article) => {
      if (!article.clusterId) return true;
      return clusterPrimary.get(article.clusterId) === article.id;
    });

    const articleClusterSizes = new Map<string, number>();
    for (const article of primaryArticles) {
      if (!article.clusterId) {
        articleClusterSizes.set(article.id, 1);
      } else {
        articleClusterSizes.set(article.id, clusterSizes.get(article.clusterId) ?? 1);
      }
    }

    let selected = this.ranking.selectTopArticles(
      primaryArticles,
      articleClusterSizes,
      args.dailyItemsMin,
      args.dailyItemsMax,
      args.dailyItemsTarget,
      {
        lookbackDays: args.lookbackDays,
        now,
      },
    );

    if (!selected.length) {
      return {
        selectedCount: 0,
        selectedArticleIds: [],
        generatedPostId: undefined,
        reusedExistingPost: false,
        outputLanguage,
      };
    }

    const selectedIds = selected.map((article) => article.id);
    const idsToEnrich = selected.filter((article) => !article.fullText).map((article) => article.id);

    if (idsToEnrich.length) {
      await this.enrichSelectedArticles(idsToEnrich, 3);
      selected = await this.resolveOrderedArticles(selectedIds);
    }

    // This runs after deterministic ranking and is intentionally fail-open: the
    // harness owns only its redacted ledger, never publishing workflow state.
    await this.observeEditorialShadow({ pipelineRunId: args.runId, articles: selected });

    for (const article of selected) {
      await this.persistence.updateArticleRelevance({
        articleId: article.id,
        relevanceScore: this.ranking.scoreArticle(article, articleClusterSizes.get(article.id) ?? 1),
      });
    }

    const generated = await this.postGenerator.generateDailyPost(selected, outputLanguage);
    const citationCatalog = generated.citationCatalog?.length
      ? generated.citationCatalog
      : buildCitationCatalogFromArticles(selected);

    const dailyPost = await this.persistence.createDailyPost({
      postDate,
      headline: generated.headline,
      contentMarkdown: generated.markdown,
      contentText: generated.text,
      generatedBy: generated.provider,
      metadata: {
        run_id: args.runId,
        selected_article_ids: selected.map((item) => item.id),
        output_language: outputLanguage,
        citation_catalog: citationCatalog,
        prompt_snapshot: generated.promptSnapshot,
      },
    });

    for (let idx = 0; idx < selected.length; idx += 1) {
      const article = selected[idx];
      await this.persistence.transitionArticleToSelected({
        articleId: article.id,
        fromStatus: article.status,
      });
      await this.persistence.createDailyPostItem({
        postId: dailyPost.id,
        articleId: article.id,
        position: idx + 1,
        rationale: `rank=${this.ranking.scoreArticle(article, articleClusterSizes.get(article.id) ?? 1)}`,
      });
    }

    await this.draftWriter.upsertPipelineDraft({
      runId: args.runId,
      postDate,
      dailyPostId: dailyPost.id,
      outputLanguage,
      headline: dailyPost.headline,
      contentMarkdown: dailyPost.contentMarkdown,
      contentText: dailyPost.contentText,
      selectedNews: serializeSelectedNews(selected, citationCatalog),
      citationCatalog,
    });

    return {
      selectedCount: selected.length,
      selectedArticleIds: selected.map((item) => item.id),
      generatedPostId: dailyPost.id,
      reusedExistingPost: false,
      outputLanguage,
      generatedBy: generated.provider,
      ...(typeof generated.promptSnapshot.fallback_reason === "string"
        ? { fallbackReason: generated.promptSnapshot.fallback_reason }
        : {}),
    };
  }
}
