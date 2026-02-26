import { Router, type Request, type Response } from "express";
import {
  ArticleStatus,
  Topic,
  type Prisma,
} from "@prisma/client";
import { env } from "../config/env.js";
import { prisma } from "../db/client.js";
import { markSourcesFetchedForRun } from "../services/pipeline.js";
import { enrichArticle } from "../services/enrichment.js";
import { parseJson } from "../utils/json.js";
import { redactSensitive } from "../utils/redact.js";
import { ingestionWindowBoundsUtc } from "../services/newsDatePolicy.js";
import { ContentInvariantError } from "../services/content/invariants.js";
import { transitionArticleStatus } from "../services/content/application.js";
import { createCpoPricingEngineRouter } from "./cpoPricingEngine.js";
import { createDedupEngineRouter } from "./dedupEngine.js";
import { createHealthRouter } from "./health.js";
import { createLocalLlmRouter } from "./localLlm.js";
import { createNewsletterRouter } from "./newsletter.js";
import { createPipelineRouter } from "./pipeline.js";
import { createPlatformAdminRouter } from "./platformAdmin.js";
import { createPostsRouter } from "./posts.js";
import { createSourcesRouter } from "./sources.js";
import { createSystemRouter } from "./system.js";
import { createOAuthDpopAuthMiddleware } from "../security/oauthDpop.js";
import { parseBooleanQuery, sendError } from "./http.js";

function parseArticle(article: any) {
  return {
    ...article,
    tagsJson: parseJson(article.tagsJson, []),
    entitiesJson: parseJson(article.entitiesJson, {}),
    signalsJson: parseJson(article.signalsJson, {}),
    extractedFactsJson: parseJson(article.extractedFactsJson, {}),
  };
}

function parseSource(source: any) {
  const authRaw = String(source.authJson ?? "").trim();
  const authConfigured = Boolean(authRaw && authRaw !== "null" && authRaw !== "{}");
  const config = parseJson(source.configJson, {});
  return {
    ...source,
    sourceType: source.sourceType,
    tagsJson: parseJson(source.tagsJson, []),
    // If user mistakenly pastes secrets into configJson, never echo them back.
    configJson: redactSensitive(config),
    // Never return auth payloads to the dashboard/API. Secrets belong in runtime secrets (.env) panel.
    authJson: null,
    authConfigured,
  };
}

function parseSortDir(value: unknown): Prisma.SortOrder {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "asc" ? "asc" : "desc";
}

function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim();
  return raw && allowed.has(raw) ? raw : fallback;
}

async function loadArticleDetail(articleId: number) {
  const row = await prisma.article.findUnique({
    where: { id: articleId },
    include: {
      source: true,
      rawItem: true,
      relatedLinks: true,
      variants: { orderBy: { updatedAt: "desc" } },
      cluster: true,
    },
  });
  if (!row) return null;

  const parsed = parseArticle(row);
  const { embedding, ...article } = parsed as any;

  return {
    article: {
      ...article,
      embeddingSize: embedding ? Number(embedding.length ?? 0) : 0,
    },
    source: parseSource(row.source),
    rawItem: row.rawItem
      ? {
        ...row.rawItem,
        rawPayload: parseJson(row.rawItem.rawPayload, null),
      }
      : null,
    relatedLinks: row.relatedLinks,
    variants: (row.variants || []).map((variant) => ({
      ...variant,
      requestJson: redactSensitive(parseJson(variant.requestJson, null)),
      responseJson: redactSensitive(parseJson(variant.responseJson, null)),
    })),
    cluster: row.cluster ? { id: row.cluster.id, primaryArticleId: row.cluster.primaryArticleId } : null,
  };
}

export function createApiRouter() {
  const router = Router();
  const oauthDpopAuth = createOAuthDpopAuthMiddleware();

  router.use(createHealthRouter());
  router.use(oauthDpopAuth);

  router.use("/cpo-pricing-engine", createCpoPricingEngineRouter());
  router.use("/dedup-engine", createDedupEngineRouter());
  router.use(createPlatformAdminRouter());

  router.use(createSourcesRouter());
  router.use(createNewsletterRouter({ markSourcesFetchedForRun }));
  router.use(createPipelineRouter());
  router.use(createSystemRouter());
  router.use(createPostsRouter());
  router.get("/articles/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 100), 500));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const sortBy = parseSortBy(
      request.query.sortBy,
      new Set(["createdAt", "publishedAt", "id", "jargonScore", "is2026Trend"]),
      "createdAt",
    );
    const sortDir = parseSortDir(request.query.sortDir);
    const includeAllDates = parseBooleanQuery(request.query.includeAllDates) ?? false;
    const hideDuplicates = parseBooleanQuery(request.query.hideDuplicates) ?? false;

    const where: Prisma.ArticleWhereInput = {};
    if (request.query.topic) {
      where.topic = request.query.topic as Topic;
    }
    if (request.query.status) {
      where.status = request.query.status as ArticleStatus;
    } else if (hideDuplicates) {
      where.status = { not: ArticleStatus.duplicate };
    }
    if (request.query.search) {
      where.OR = [
        { title: { contains: String(request.query.search) } },
        { url: { contains: String(request.query.search) } },
      ];
    }
    if (request.query.sourceId) {
      where.sourceId = Number(request.query.sourceId);
    }
    if (request.query.trendPack) {
      const trendPacks = String(request.query.trendPack)
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      if (trendPacks.length === 1) {
        where.trendPack = trendPacks[0];
      } else if (trendPacks.length > 1) {
        where.trendPack = { in: trendPacks };
      }
    }
    const is2026Trend = parseBooleanQuery(request.query.is2026Trend);
    if (is2026Trend !== undefined) {
      where.is2026Trend = is2026Trend;
    }

    const jargonMinRaw = Number(request.query.jargonMin);
    const jargonMaxRaw = Number(request.query.jargonMax);
    const jargonScore: Prisma.FloatNullableFilter = {};
    if (Number.isFinite(jargonMinRaw)) jargonScore.gte = jargonMinRaw;
    if (Number.isFinite(jargonMaxRaw)) jargonScore.lte = jargonMaxRaw;
    if (Object.keys(jargonScore).length > 0) where.jargonScore = jargonScore;

    const now = new Date();
    const windowBounds = ingestionWindowBoundsUtc(now, env.INGEST_LOOKBACK_DAYS);
    const effectiveDateWhere: Prisma.ArticleWhereInput = {
      publishedAt: { gte: windowBounds.startInclusive, lt: windowBounds.endExclusive },
    };
    const finalWhere = includeAllDates ? where : { AND: [where, effectiveDateWhere] };

    const orderBy: Prisma.ArticleOrderByWithRelationInput[] = [];
    if (sortBy === "publishedAt") {
      orderBy.push({ publishedAt: sortDir }, { id: sortDir });
    } else if (sortBy === "jargonScore") {
      orderBy.push({ jargonScore: sortDir }, { publishedAt: "desc" }, { id: "desc" });
    } else if (sortBy === "is2026Trend") {
      orderBy.push({ is2026Trend: sortDir }, { jargonScore: "desc" }, { publishedAt: "desc" }, { id: "desc" });
    } else if (sortBy === "id") {
      orderBy.push({ id: sortDir });
    } else {
      orderBy.push({ createdAt: sortDir }, { id: sortDir });
    }

    const [rows, total] = await Promise.all([
      prisma.article.findMany({ where: finalWhere, orderBy, take: limit, skip: offset }),
      prisma.article.count({ where: finalWhere }),
    ]);

    reply.json({
      items: rows.map(parseArticle),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
      effectiveWindowUtc: includeAllDates
        ? null
        : {
            startDate: windowBounds.startDate,
            endDate: windowBounds.endDate,
            lookbackDays: env.INGEST_LOOKBACK_DAYS,
          },
    });
  });

  router.get("/articles/:articleId", async (request, reply) => {
    const articleId = Number(request.params.articleId);
    const payload = await loadArticleDetail(articleId);
    if (!payload) return reply.status(404).json({ detail: "Article not found" });
    reply.json(payload);
  });

  router.post("/articles/:articleId/enrich", async (request, reply) => {
    const articleId = Number(request.params.articleId);
    const row = await prisma.article.findUnique({ where: { id: articleId } });
    if (!row) return reply.status(404).json({ detail: "Article not found" });

    await enrichArticle(articleId);

    const payload = await loadArticleDetail(articleId);
    if (!payload) return reply.status(404).json({ detail: "Article not found" });
    reply.json(payload);
  });

  router.post("/articles/enrich/backfill", async (request, reply) => {
    const days = Math.max(0, Math.min(Number((request.body as any)?.days ?? env.INGEST_LOOKBACK_DAYS), 30));
    const limit = Math.max(1, Math.min(Number((request.body as any)?.limit ?? env.ENRICH_MAX_PER_RUN), 2000));
    const concurrency = Math.max(1, Math.min(Number((request.body as any)?.concurrency ?? env.ENRICH_CONCURRENCY), 12));

    const now = new Date();
    const midnightUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const start = new Date(midnightUtc.getTime() - days * 24 * 60 * 60 * 1000);
    const endExclusive = new Date(midnightUtc.getTime() + 24 * 60 * 60 * 1000);

    const candidates = await prisma.article.findMany({
      where: {
        fullText: null,
        publishedAt: { gte: start, lt: endExclusive },
      },
      orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
      take: limit,
    });

    const ids = candidates.map((article) => article.id);
    if (!ids.length) {
      return reply.json({ attempted: 0, filled: 0, stillMissing: 0 });
    }

    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= ids.length) return;
        await enrichArticle(ids[idx]);
      }
    });
    await Promise.all(workers);

    const filled = await prisma.article.count({ where: { id: { in: ids }, fullText: { not: null } } });
    reply.json({
      attempted: ids.length,
      filled,
      stillMissing: Math.max(0, ids.length - filled),
      windowUtc: {
        startDate: start.toISOString().slice(0, 10),
        endDate: midnightUtc.toISOString().slice(0, 10),
      },
    });
  });

  router.patch("/articles/:articleId/status", async (request, reply) => {
    const articleId = Number(request.params.articleId);
    const row = await prisma.article.findUnique({ where: { id: articleId } });
    if (!row) return reply.status(404).json({ detail: "Article not found" });

    const status = (request.body as any)?.status as ArticleStatus;
    try {
      await transitionArticleStatus({
        articleId,
        toStatus: status,
        reason: "api_manual_status_patch",
        fromStatus: row.status,
        persistence: {
          async loadArticleStatus(targetArticleId) {
            const current = await prisma.article.findUnique({
              where: { id: targetArticleId },
              select: { status: true },
            });
            return current?.status ?? null;
          },
          async persistArticleStatus(targetArticleId, nextStatus) {
            await prisma.article.update({
              where: { id: targetArticleId },
              data: { status: nextStatus },
            });
          },
        },
      });
    } catch (error) {
      if (error instanceof ContentInvariantError) {
        return reply.status(409).json({
          detail: error.message,
          code: error.code,
          violations: error.violations,
        });
      }
      throw error;
    }
    const updated = await prisma.article.findUnique({ where: { id: articleId } });
    if (!updated) return reply.status(404).json({ detail: "Article not found" });
    reply.json(parseArticle(updated));
  });

  router.get("/article-variants/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 100), 500));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const language = request.query.language ? String(request.query.language).trim().toLowerCase() : undefined;
    const search = request.query.search ? String(request.query.search) : undefined;
    const articleId = request.query.articleId ? Number(request.query.articleId) : undefined;
    const sortBy = parseSortBy(
      request.query.sortBy,
      new Set(["updatedAt", "createdAt", "articlePublishedAt", "id"]),
      "updatedAt",
    );
    const sortDir = parseSortDir(request.query.sortDir);

    const where: Prisma.ArticleVariantWhereInput = {};
    if (language) where.language = language;
    if (Number.isFinite(articleId as any)) where.articleId = articleId;
    if (search) {
      where.OR = [
        { title: { contains: search } },
        { summary: { contains: search } },
      ];
    }

    const orderBy: Prisma.ArticleVariantOrderByWithRelationInput[] = [];
    if (sortBy === "articlePublishedAt") {
      orderBy.push({ article: { publishedAt: sortDir } }, { updatedAt: "desc" }, { id: "asc" });
    } else if (sortBy === "createdAt") {
      orderBy.push({ createdAt: sortDir }, { id: "asc" });
    } else if (sortBy === "id") {
      orderBy.push({ id: sortDir });
    } else {
      orderBy.push({ updatedAt: sortDir }, { id: "asc" });
    }

    const [rows, total] = await Promise.all([
      prisma.articleVariant.findMany({
        where,
        orderBy,
        take: limit,
        skip: offset,
        include: { article: { select: { id: true, title: true, url: true, topic: true, publishedAt: true } } },
      }),
      prisma.articleVariant.count({ where }),
    ]);

    reply.json({
      items: rows.map((row) => ({
        ...row,
        requestJson: undefined,
        responseJson: undefined,
        article: row.article,
      })),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
    });
  });

  router.get("/article-variants/:variantId", async (request, reply) => {
    const id = String(request.params.variantId || "");
    const row = await prisma.articleVariant.findUnique({
      where: { id },
      include: {
        article: {
          include: { source: true },
        },
      },
    });
    if (!row) return reply.status(404).json({ detail: "Article variant not found" });

    const parsedArticle = parseArticle(row.article);
    const { embedding, ...article } = parsedArticle as any;

    reply.json({
      variant: {
        ...row,
        requestJson: redactSensitive(parseJson(row.requestJson, null)),
        responseJson: redactSensitive(parseJson(row.responseJson, null)),
      },
      article: {
        ...article,
        embeddingSize: embedding ? Number(embedding.length ?? 0) : 0,
      },
      source: parseSource(row.article.source),
    });
  });

  router.use(createLocalLlmRouter());

  router.get("/clusters/:clusterId", async (request, reply) => {
    const clusterId = Number(request.params.clusterId);
    const cluster = await prisma.dedupCluster.findUnique({ where: { id: clusterId } });
    if (!cluster) return reply.status(404).json({ detail: "Cluster not found" });

    const articles = await prisma.article.findMany({ where: { clusterId }, orderBy: { id: "asc" }, select: { id: true } });
    reply.json({
      clusterId: cluster.id,
      primaryArticleId: cluster.primaryArticleId,
      articleIds: articles.map((item) => item.id),
    });
  });

  router.use((error: unknown, _request: Request, reply: Response, _next: () => void) => {
    sendError(reply, error);
  });

  return router;
}
