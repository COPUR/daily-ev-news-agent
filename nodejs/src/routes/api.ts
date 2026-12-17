import { Router, type Request, type Response } from "express";
import mongoose from "mongoose";
import { ArticleStatus, type ArticleStatus as ArticleStatusValue, Topic, type SortOrder } from "../domain/persistence.js";
import {
  ArticleModel, DedupClusterModel, RawItemModel, SourceModel,
} from "../infrastructure/mongodb/models.js";
import { env } from "../config/env.js";
import { markSourcesFetchedForRun } from "../services/pipeline.js";
import { enrichArticle } from "../services/enrichment.js";
import { redactSensitive } from "../utils/redact.js";
import { ingestionWindowBoundsUtc } from "../services/newsDatePolicy.js";
import { ContentInvariantError } from "../services/content/invariants.js";
import { transitionArticleStatus } from "../services/content/application.js";
import { createCpoPricingEngineRouter } from "./cpoPricingEngine.js";
import { createEpdkStationsRouter } from "./epdkStations.js";
import { createCatalogRouter } from "./catalog.js";
import { createDedupEngineRouter } from "./dedupEngine.js";
import { createLivenessHealthRouter, createOperationalHealthRouter } from "./health.js";
import { createLocalLlmRouter } from "./localLlm.js";
import { createNewsletterRouter } from "./newsletter.js";
import { createChannelsRouter } from "./channels.js";
import { createPipelineRouter } from "./pipeline.js";
import { createMediaPipelineRouter } from "./mediaPipeline.js";
import { createPlatformAdminRouter } from "./platformAdmin.js";
import { createPostsRouter } from "./posts.js";
import { createSourcesRouter } from "./sources.js";
import { createScraperImprovementsRouter } from "./scraperImprovements.js";
import { createSystemRouter } from "./system.js";
import { createOAuthDpopAuthMiddleware, createOAuthScopeAuthorizationMiddleware } from "../security/oauthDpop.js";
import { parseBooleanQuery, sendError } from "./http.js";
import { createMetricsRouter } from "../infrastructure/observability/metrics.js";
import { createXOAuthAdminRouter, createXOAuthCallbackRouter } from "./xOAuth.js";
import { createSocialVaultRouter } from "./socialVault.js";
import { createDenWorkspaceRouter } from "./denWorkspace.js";
import { createPasskeyAuthRouter } from "./passkeyAuth.js";
import { createLocalOidcDiscoveryRouter, createLocalOidcIssuer } from "../security/localOidcIssuer.js";
import { platformAdminService } from "../services/platformAdmin/index.js";
import { scraperImprovementApplication } from "../services/scraperImprovement/index.js";
import { pendingArticleEnrichmentFilter } from "../infrastructure/mongodb/articleEnrichmentQuery.js";
import { assertOperationalRoutesProtected } from "../security/operationalRoutePolicy.js";

function parseArticle(article: Record<string, any>) {
  const { _id, embedding, variants, relatedLinks, ...publicArticle } = article;
  return { id: String(_id), ...publicArticle, embeddingSize: embedding ? Number(embedding.length ?? 0) : 0 };
}

function parseSource(source: Record<string, any> | null) {
  if (!source) return null;
  const authConfigured = Boolean(source.auth && typeof source.auth === "object" && Object.keys(source.auth).length);
  const { _id, auth: _auth, ...safe } = source;
  return { id: String(_id), ...safe, config: redactSensitive(source.config ?? {}), auth: null, authConfigured };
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

async function loadArticleDetail(articleId: string) {
  if (!mongoose.isValidObjectId(articleId)) return null;
  const row = await ArticleModel.findById(articleId).lean() as Record<string, any> | null;
  if (!row) return null;
  const [source, rawItem, cluster] = await Promise.all([
    SourceModel.findById(row.sourceId).lean() as Promise<Record<string, any> | null>,
    row.rawItemId == null ? null : RawItemModel.findById(row.rawItemId).lean() as Promise<Record<string, any> | null>,
    row.clusterId == null ? null : DedupClusterModel.findById(row.clusterId).select({ primaryArticleId: 1, memberArticleIds: 1 }).lean(),
  ]);
  return {
    article: parseArticle(row), source: parseSource(source), rawItem,
    relatedLinks: row.relatedLinks ?? [],
    variants: (Array.isArray(row.variants) ? row.variants : [])
      .sort((left: any, right: any) => new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime())
      .map((variant: any) => ({ ...variant, request: redactSensitive(variant.request), response: redactSensitive(variant.response) })),
    cluster,
  };
}

export function createApiRouter() {
  assertOperationalRoutesProtected({
    nodeEnv: env.NODE_ENV,
    oauthDpopEnabled: env.OAUTH2_DPOP_ENABLED,
    bypassPaths: env.OAUTH2_BYPASS_PATHS,
  });
  const router = Router();
  // Only status-only liveness/readiness responses are public. Diagnostics and
  // public-listener metrics are registered after both OAuth layers; cluster
  // Prometheus uses the separately network-isolated metrics listener.
  router.use(createLivenessHealthRouter());
  if (env.AUTH_MODE === "local-issuer") {
    const localIssuer = createLocalOidcIssuer({
      authMode: env.AUTH_MODE,
      nodeEnv: env.NODE_ENV,
      publicBaseUrl: String(env.PUBLIC_BASE_URL || `http://localhost:${env.HOST_PORT}`), // 12f-allow: local OIDC issuer URL derived from PUBLIC_BASE_URL or HOST_PORT
      audience: String(env.OAUTH2_AUDIENCE || "daily-ev-api"),
      tokenTtlSeconds: env.INTERNAL_AUTH_TOKEN_TTL_SECONDS,
    });
    router.use(createLocalOidcDiscoveryRouter(localIssuer));
  }
  router.use(createPasskeyAuthRouter());
  router.use(createXOAuthCallbackRouter());
  router.use(createOAuthDpopAuthMiddleware());
  router.use(createOAuthScopeAuthorizationMiddleware());
  router.use(createOperationalHealthRouter());
  router.use(createMetricsRouter());
  router.use(createXOAuthAdminRouter());
  router.use(createSocialVaultRouter());
  router.use(createDenWorkspaceRouter());
  router.use("/cpo-pricing-engine", createCpoPricingEngineRouter());
  router.use("/epdk", createEpdkStationsRouter());
  router.use(createCatalogRouter());
  router.use("/dedup-engine", createDedupEngineRouter());
  router.use(createPlatformAdminRouter());
  router.use(createSourcesRouter());
  router.use(createScraperImprovementsRouter({ application: scraperImprovementApplication }));
  router.use(createChannelsRouter());
  router.use(createNewsletterRouter({
    markSourcesFetchedForRun,
    authorizeHitlPublish: (request) => platformAdminService().authorizeSecretAdminAccess(request),
    authorizeOperatorAccess: (request) => platformAdminService().authorizeOperatorAccess(request),
    authorizeOwnerAccess: (request) => platformAdminService().authorizeOwnerAccess(request),
  }));
  router.use(createPipelineRouter());
  router.use(createMediaPipelineRouter());
  router.use(createSystemRouter());
  router.use(createPostsRouter());

  router.get("/articles/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 100), 500));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const sortBy = parseSortBy(request.query.sortBy, new Set(["createdAt", "publishedAt", "id", "jargonScore", "is2026Trend"]), "createdAt");
    const sortDir = parseSortDir(request.query.sortDir);
    const includeAllDates = parseBooleanQuery(request.query.includeAllDates) ?? false;
    const hideDuplicates = parseBooleanQuery(request.query.hideDuplicates) ?? false;
    const filter: Record<string, any> = {};
    if (request.query.topic) filter.topic = request.query.topic as Topic;
    if (request.query.status) filter.status = request.query.status as ArticleStatusValue;
    else if (hideDuplicates) filter.status = { $ne: ArticleStatus.duplicate };
    const search = safeRegex(request.query.search);
    if (search) filter.$or = [{ title: search }, { url: search }];
    if (request.query.sourceId && mongoose.isValidObjectId(request.query.sourceId)) filter.sourceId = String(request.query.sourceId);
    if (request.query.trendPack) {
      const packs = String(request.query.trendPack).split(",").map((item) => item.trim()).filter(Boolean);
      if (packs.length) filter.trendPack = packs.length === 1 ? packs[0] : { $in: packs };
    }
    const isTrend = parseBooleanQuery(request.query.is2026Trend);
    if (isTrend !== undefined) filter.is2026Trend = isTrend;
    const jargon: Record<string, number> = {};
    const min = Number(request.query.jargonMin); const max = Number(request.query.jargonMax);
    if (Number.isFinite(min)) jargon.$gte = min;
    if (Number.isFinite(max)) jargon.$lte = max;
    if (Object.keys(jargon).length) filter.jargonScore = jargon;
    const windowBounds = ingestionWindowBoundsUtc(new Date(), env.INGEST_LOOKBACK_DAYS);
    if (!includeAllDates) filter.publishedAt = { $gte: windowBounds.startInclusive, $lt: windowBounds.endExclusive };

    const direction = sortDir === "asc" ? 1 : -1;
    const sort: Record<string, 1 | -1> = sortBy === "publishedAt" ? { publishedAt: direction, _id: direction }
      : sortBy === "jargonScore" ? { jargonScore: direction, publishedAt: -1, _id: -1 }
      : sortBy === "is2026Trend" ? { is2026Trend: direction, jargonScore: -1, publishedAt: -1, _id: -1 }
      : sortBy === "id" ? { _id: direction } : { createdAt: direction, _id: direction };
    const [rows, total] = await Promise.all([
      ArticleModel.find(filter).sort(sort).skip(offset).limit(limit).select({ embedding: 0, variants: 0, relatedLinks: 0 }).lean() as Promise<Array<Record<string, any>>>,
      ArticleModel.countDocuments(filter),
    ]);
    reply.json({ items: rows.map(parseArticle), total, limit, offset, sortBy, sortDir,
      hasMore: offset + rows.length < total,
      effectiveWindowUtc: includeAllDates ? null : { startDate: windowBounds.startDate, endDate: windowBounds.endDate, lookbackDays: env.INGEST_LOOKBACK_DAYS } });
  });

  router.get("/articles/:articleId", async (request, reply) => {
    const payload = await loadArticleDetail(String(request.params.articleId));
    return payload ? reply.json(payload) : reply.status(404).json({ detail: "Article not found" });
  });

  router.post("/articles/:articleId/enrich", async (request, reply) => {
    const articleId = String(request.params.articleId);
    if (!mongoose.isValidObjectId(articleId) || !await ArticleModel.exists({ _id: articleId })) return reply.status(404).json({ detail: "Article not found" });
    await enrichArticle(articleId);
    const payload = await loadArticleDetail(articleId);
    return payload ? reply.json(payload) : reply.status(404).json({ detail: "Article not found" });
  });

  router.post("/articles/enrich/backfill", async (request, reply) => {
    const days = Math.max(0, Math.min(Number((request.body as any)?.days ?? env.INGEST_LOOKBACK_DAYS), 30));
    const limit = Math.max(1, Math.min(Number((request.body as any)?.limit ?? env.ENRICH_MAX_PER_RUN), 2000));
    const concurrency = Math.max(1, Math.min(Number((request.body as any)?.concurrency ?? env.ENRICH_CONCURRENCY), 12));
    const now = new Date();
    const midnightUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const start = new Date(midnightUtc.getTime() - days * 86_400_000);
    const endExclusive = new Date(midnightUtc.getTime() + 86_400_000);
    const candidates = await ArticleModel.find(pendingArticleEnrichmentFilter({
      publishedAt: { $gte: start, $lt: endExclusive },
    }))
      .sort({ publishedAt: -1, _id: -1 }).limit(limit).select({ _id: 1 }).lean() as Array<{ _id: unknown }>;
    const ids = candidates.map((article) => String(article._id));
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
      while (cursor < ids.length) { const index = cursor; cursor += 1; await enrichArticle(ids[index]); }
    }));
    const [filled, factsFilled] = ids.length ? await Promise.all([
      ArticleModel.countDocuments({ _id: { $in: ids }, fullText: { $ne: null } }),
      ArticleModel.countDocuments({ _id: { $in: ids }, extractedFacts: { $ne: null } }),
    ]) : [0, 0];
    reply.json({ attempted: ids.length, filled, factsFilled, stillMissing: ids.length - filled,
      stillMissingFacts: ids.length - factsFilled,
      windowUtc: { startDate: start.toISOString().slice(0, 10), endDate: midnightUtc.toISOString().slice(0, 10) } });
  });

  router.patch("/articles/:articleId/status", async (request, reply) => {
    const articleId = String(request.params.articleId);
    if (!mongoose.isValidObjectId(articleId)) return reply.status(404).json({ detail: "Article not found" });
    const row = await ArticleModel.findById(articleId).select({ status: 1 }).lean() as { status: ArticleStatusValue } | null;
    if (!row) return reply.status(404).json({ detail: "Article not found" });
    const status = (request.body as any)?.status as ArticleStatusValue;
    try {
      await transitionArticleStatus({ articleId, toStatus: status, fromStatus: row.status, reason: "api_manual_status_patch", persistence: {
        async loadArticleStatus(id) {
          const current = await ArticleModel.findById(id).select({ status: 1 }).lean() as { status?: ArticleStatusValue } | null;
          return current?.status ?? null;
        },
        async persistArticleStatus(id, nextStatus) {
          const changed = await ArticleModel.updateOne({ _id: id, status: row.status }, { $set: { status: nextStatus } });
          if (changed.matchedCount !== 1) throw new ContentInvariantError("Article status changed concurrently.", []);
        },
      } });
    } catch (error) {
      if (error instanceof ContentInvariantError) return reply.status(409).json({ detail: error.message, code: error.code, violations: error.violations });
      throw error;
    }
    const updated = await ArticleModel.findById(articleId).select({ embedding: 0, variants: 0, relatedLinks: 0 }).lean() as Record<string, any> | null;
    return updated ? reply.json(parseArticle(updated)) : reply.status(404).json({ detail: "Article not found" });
  });

  router.get("/article-variants/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 100), 500));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const sortBy = parseSortBy(request.query.sortBy, new Set(["updatedAt", "createdAt", "articlePublishedAt", "id"]), "updatedAt");
    const direction = parseSortDir(request.query.sortDir) === "asc" ? 1 : -1;
    const variantMatch: Record<string, any> = {};
    if (request.query.language) variantMatch["variants.language"] = String(request.query.language).trim().toLowerCase();
    if (request.query.articleId && mongoose.isValidObjectId(request.query.articleId)) variantMatch._id = new mongoose.Types.ObjectId(String(request.query.articleId));
    const search = safeRegex(request.query.search);
    if (search) variantMatch.$or = [{ "variants.title": search }, { "variants.summary": search }];
    const sortField = sortBy === "articlePublishedAt" ? "publishedAt" : `variants.${sortBy}`;
    const pipeline: any[] = [{ $unwind: "$variants" }, { $match: variantMatch }, { $sort: { [sortField]: direction, "variants.id": 1 } },
      { $facet: { items: [{ $skip: offset }, { $limit: limit }, { $project: { _id: 0, variant: "$variants", article: { id: { $toString: "$_id" }, title: "$title", url: "$url", topic: "$topic", publishedAt: "$publishedAt" } } }], total: [{ $count: "count" }] } }];
    const [result] = await ArticleModel.aggregate<any>(pipeline);
    const items = (result?.items ?? []).map((item: any) => ({ ...item.variant, request: undefined, response: undefined, article: item.article }));
    const total = Number(result?.total?.[0]?.count || 0);
    reply.json({ items, total, limit, offset, sortBy, sortDir: direction === 1 ? "asc" : "desc", hasMore: offset + items.length < total });
  });

  router.get("/article-variants/:variantId", async (request, reply) => {
    const id = String(request.params.variantId || "");
    const row = await ArticleModel.findOne({ "variants.id": id }).lean() as Record<string, any> | null;
    if (!row) return reply.status(404).json({ detail: "Article variant not found" });
    const variant = (row.variants as Array<Record<string, any>>).find((item) => item.id === id);
    const source = await SourceModel.findById(row.sourceId).lean() as Record<string, any> | null;
    return reply.json({ variant: { ...variant, request: redactSensitive(variant?.request), response: redactSensitive(variant?.response) }, article: parseArticle(row), source: parseSource(source) });
  });

  router.use(createLocalLlmRouter());
  router.get("/clusters/:clusterId", async (request, reply) => {
    const clusterId = String(request.params.clusterId);
    if (!mongoose.isValidObjectId(clusterId)) return reply.status(404).json({ detail: "Cluster not found" });
    const cluster = await DedupClusterModel.findById(clusterId).lean() as Record<string, any> | null;
    if (!cluster) return reply.status(404).json({ detail: "Cluster not found" });
    reply.json({ clusterId: String(cluster._id), primaryArticleId: String(cluster.primaryArticleId), articleIds: (cluster.memberArticleIds ?? []).map(String) });
  });

  router.use((error: unknown, _request: Request, reply: Response, _next: () => void) => sendError(reply, error));
  return router;
}
