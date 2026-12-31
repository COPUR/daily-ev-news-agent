import type { ArticleStatus as ArticleStatusValue, SortOrder, Topic } from "../../domain/persistence.js";
import { env } from "../../config/env.js";
import { redactHttpResponseEvidence } from "../../infrastructure/http/responseRedaction.js";
import { enrichArticle } from "../enrichment.js";
import { ingestionWindowBoundsUtc } from "../newsDatePolicy.js";
import { transitionArticleStatus } from "./application.js";
import { ContentInvariantError } from "./invariants.js";
import type { ContentArticleRepositoryPort } from "./articlePorts.js";

function parseArticle(article: Record<string, any>) {
  const { _id, embedding, variants, relatedLinks, ...publicArticle } = article;
  return {
    id: String(_id ?? article.id ?? ""),
    ...publicArticle,
    embeddingSize: embedding ? Number(embedding.length ?? 0) : 0,
  };
}

function parseSource(source: Record<string, any> | null) {
  if (!source) return null;
  const authConfigured = Boolean(source.auth && typeof source.auth === "object" && Object.keys(source.auth).length);
  const { _id, auth: _auth, ...safe } = source;
  return {
    id: String(_id ?? source.id ?? ""),
    ...safe,
    config: redactHttpResponseEvidence(source.config ?? {}),
    auth: null,
    authConfigured,
  };
}

function parseSortDir(value: unknown): SortOrder {
  return String(value ?? "").trim().toLowerCase() === "asc" ? "asc" : "desc";
}

function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim();
  return raw && allowed.has(raw) ? raw : fallback;
}

function safeRegex(value: unknown): RegExp | null {
  const text = String(value ?? "").trim().slice(0, 120);
  return text ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : null;
}

export class ContentArticleApplicationService {
  constructor(
    private readonly repository: ContentArticleRepositoryPort,
    private readonly enrichById: (articleId: string) => Promise<unknown> = enrichArticle,
  ) {}

  async listArticlesPage(input: {
    limit?: unknown;
    offset?: unknown;
    sortBy?: unknown;
    sortDir?: unknown;
    includeAllDates?: boolean;
    hideDuplicates?: boolean;
    topic?: unknown;
    status?: unknown;
    search?: unknown;
    sourceId?: unknown;
    trendPack?: unknown;
    is2026Trend?: boolean;
    jargonMin?: unknown;
    jargonMax?: unknown;
  }) {
    const limit = Math.max(1, Math.min(Number(input.limit ?? 100), 500));
    const offset = Math.max(0, Number(input.offset ?? 0));
    const sortBy = parseSortBy(input.sortBy, new Set(["createdAt", "publishedAt", "id", "jargonScore", "is2026Trend"]), "createdAt");
    const sortDir = parseSortDir(input.sortDir);
    const includeAllDates = Boolean(input.includeAllDates);
    const hideDuplicates = Boolean(input.hideDuplicates);
    const trendPacks = input.trendPack
      ? String(input.trendPack).split(",").map((item) => item.trim()).filter(Boolean)
      : undefined;
    const min = Number(input.jargonMin);
    const max = Number(input.jargonMax);
    const windowBounds = ingestionWindowBoundsUtc(new Date(), env.INGEST_LOOKBACK_DAYS);

    const { rows, total } = await this.repository.listArticlesPage({
      topic: input.topic ? (input.topic as Topic) : undefined,
      status: input.status ? (input.status as ArticleStatusValue) : undefined,
      hideDuplicates,
      searchRegex: safeRegex(input.search),
      sourceId: input.sourceId ? String(input.sourceId) : undefined,
      trendPacks,
      is2026Trend: input.is2026Trend,
      jargonMin: Number.isFinite(min) ? min : undefined,
      jargonMax: Number.isFinite(max) ? max : undefined,
      publishedWindow: includeAllDates
        ? null
        : { startInclusive: windowBounds.startInclusive, endExclusive: windowBounds.endExclusive },
      limit,
      offset,
      sortBy,
      sortDir,
    });

    return {
      items: rows.map(parseArticle),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
      effectiveWindowUtc: includeAllDates
        ? null
        : { startDate: windowBounds.startDate, endDate: windowBounds.endDate, lookbackDays: env.INGEST_LOOKBACK_DAYS },
    };
  }

  async getArticleDetail(articleId: string) {
    const bundle = await this.repository.loadArticleDetailBundle(articleId);
    if (!bundle) return null;
    return {
      article: parseArticle(bundle.article),
      source: parseSource(bundle.source),
      rawItem: bundle.rawItem,
      relatedLinks: bundle.article.relatedLinks ?? [],
      variants: (Array.isArray(bundle.article.variants) ? bundle.article.variants : [])
        .sort((left: any, right: any) => new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime())
        .map((variant: any) => ({
          ...variant,
          request: redactHttpResponseEvidence(variant.request),
          response: redactHttpResponseEvidence(variant.response),
        })),
      cluster: bundle.cluster,
    };
  }

  async enrichSingleArticle(articleId: string) {
    if (!await this.repository.articleExists(articleId)) return null;
    await this.enrichById(articleId);
    return this.getArticleDetail(articleId);
  }

  async backfillArticleEnrichment(input: { days?: unknown; limit?: unknown; concurrency?: unknown }) {
    const days = Math.max(0, Math.min(Number(input.days ?? env.INGEST_LOOKBACK_DAYS), 30));
    const limit = Math.max(1, Math.min(Number(input.limit ?? env.ENRICH_MAX_PER_RUN), 2000));
    const concurrency = Math.max(1, Math.min(Number(input.concurrency ?? env.ENRICH_CONCURRENCY), 12));
    const now = new Date();
    const midnightUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const start = new Date(midnightUtc.getTime() - days * 86_400_000);
    const endExclusive = new Date(midnightUtc.getTime() + 86_400_000);

    const ids = await this.repository.listPendingEnrichmentIds(start, endExclusive, limit);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
      while (cursor < ids.length) {
        const index = cursor;
        cursor += 1;
        await this.enrichById(ids[index]);
      }
    }));

    const { filled, factsFilled } = await this.repository.countEnrichmentProgress(ids);
    return {
      attempted: ids.length,
      filled,
      factsFilled,
      stillMissing: ids.length - filled,
      stillMissingFacts: ids.length - factsFilled,
      windowUtc: {
        startDate: start.toISOString().slice(0, 10),
        endDate: midnightUtc.toISOString().slice(0, 10),
      },
    };
  }

  async patchArticleStatus(articleId: string, toStatus: ArticleStatusValue) {
    const currentStatus = await this.repository.loadArticleStatus(articleId);
    if (!currentStatus) return null;

    await transitionArticleStatus({
      articleId,
      toStatus,
      fromStatus: currentStatus,
      reason: "api_manual_status_patch",
      persistence: {
        loadArticleStatus: (id) => this.repository.loadArticleStatus(id),
        persistArticleStatus: async (id, nextStatus) => {
          const updated = await this.repository.compareAndSetArticleStatus(id, currentStatus, nextStatus);
          if (!updated) throw new ContentInvariantError("Article status changed concurrently.", []);
        },
      },
    });

    const updated = await this.repository.findArticleSummaryById(articleId);
    return updated ? parseArticle(updated) : null;
  }

  async listArticleVariantsPage(input: {
    limit?: unknown;
    offset?: unknown;
    sortBy?: unknown;
    sortDir?: unknown;
    language?: unknown;
    articleId?: unknown;
    search?: unknown;
  }) {
    const limit = Math.max(1, Math.min(Number(input.limit ?? 100), 500));
    const offset = Math.max(0, Number(input.offset ?? 0));
    const sortBy = parseSortBy(input.sortBy, new Set(["updatedAt", "createdAt", "articlePublishedAt", "id"]), "updatedAt");
    const sortDir = parseSortDir(input.sortDir);

    const { items: rawItems, total } = await this.repository.listArticleVariantsPage({
      language: input.language ? String(input.language).trim().toLowerCase() : undefined,
      articleId: input.articleId ? String(input.articleId) : undefined,
      searchRegex: safeRegex(input.search),
      limit,
      offset,
      sortBy,
      sortDir,
    });

    const items = rawItems.map((item) => ({
      ...item.variant,
      request: undefined,
      response: undefined,
      article: item.article,
    }));

    return {
      items,
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + items.length < total,
    };
  }

  async getArticleVariantDetail(variantId: string) {
    const detail = await this.repository.findArticleVariantDetail(variantId);
    if (!detail) return null;
    return {
      variant: {
        ...detail.variant,
        request: redactHttpResponseEvidence(detail.variant?.request),
        response: redactHttpResponseEvidence(detail.variant?.response),
      },
      article: parseArticle(detail.article),
      source: parseSource(detail.source),
    };
  }
}
