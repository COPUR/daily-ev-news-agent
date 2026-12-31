import { Router, type Request, type Response } from "express";
import { type ArticleStatus as ArticleStatusValue } from "../domain/persistence.js";
import { env } from "../config/env.js";
import { markSourcesFetchedForRun } from "../services/pipeline.js";
import {
  ContentInvariantError,
  contentArticleService,
  type ContentArticleApplicationService,
} from "../services/content/index.js";
import {
  dedupClusterQueryService,
  type DedupClusterQueryService,
} from "../services/dedupEngine/index.js";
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
import { assertOperationalRoutesProtected } from "../security/operationalRoutePolicy.js";

export interface ApiRouterDependencies {
  contentArticles?: Pick<
    ContentArticleApplicationService,
    | "listArticlesPage"
    | "getArticleDetail"
    | "enrichSingleArticle"
    | "backfillArticleEnrichment"
    | "patchArticleStatus"
    | "listArticleVariantsPage"
    | "getArticleVariantDetail"
  >;
  dedupClusters?: Pick<DedupClusterQueryService, "getClusterById">;
}

export function createApiRouter(dependencies: ApiRouterDependencies = {}) {
  assertOperationalRoutesProtected({
    nodeEnv: env.NODE_ENV,
    oauthDpopEnabled: env.OAUTH2_DPOP_ENABLED,
    bypassPaths: env.OAUTH2_BYPASS_PATHS,
  });
  const resolveArticles = () => dependencies.contentArticles ?? contentArticleService();
  const resolveClusters = () => dependencies.dedupClusters ?? dedupClusterQueryService();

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
    reply.json(await resolveArticles().listArticlesPage({
      limit: request.query.limit,
      offset: request.query.offset,
      sortBy: request.query.sortBy,
      sortDir: request.query.sortDir,
      includeAllDates: parseBooleanQuery(request.query.includeAllDates) ?? false,
      hideDuplicates: parseBooleanQuery(request.query.hideDuplicates) ?? false,
      topic: request.query.topic,
      status: request.query.status,
      search: request.query.search,
      sourceId: request.query.sourceId,
      trendPack: request.query.trendPack,
      is2026Trend: parseBooleanQuery(request.query.is2026Trend),
      jargonMin: request.query.jargonMin,
      jargonMax: request.query.jargonMax,
    }));
  });

  router.get("/articles/:articleId", async (request, reply) => {
    const payload = await resolveArticles().getArticleDetail(String(request.params.articleId));
    return payload ? reply.json(payload) : reply.status(404).json({ detail: "Article not found" });
  });

  router.post("/articles/:articleId/enrich", async (request, reply) => {
    const payload = await resolveArticles().enrichSingleArticle(String(request.params.articleId));
    return payload ? reply.json(payload) : reply.status(404).json({ detail: "Article not found" });
  });

  router.post("/articles/enrich/backfill", async (request, reply) => {
    reply.json(await resolveArticles().backfillArticleEnrichment({
      days: (request.body as any)?.days,
      limit: (request.body as any)?.limit,
      concurrency: (request.body as any)?.concurrency,
    }));
  });

  router.patch("/articles/:articleId/status", async (request, reply) => {
    const articleId = String(request.params.articleId);
    const status = (request.body as any)?.status as ArticleStatusValue;
    try {
      const updated = await resolveArticles().patchArticleStatus(articleId, status);
      return updated ? reply.json(updated) : reply.status(404).json({ detail: "Article not found" });
    } catch (error) {
      if (error instanceof ContentInvariantError) {
        return reply.status(409).json({ detail: error.message, code: error.code, violations: error.violations });
      }
      throw error;
    }
  });

  router.get("/article-variants/page", async (request, reply) => {
    reply.json(await resolveArticles().listArticleVariantsPage({
      limit: request.query.limit,
      offset: request.query.offset,
      sortBy: request.query.sortBy,
      sortDir: request.query.sortDir,
      language: request.query.language,
      articleId: request.query.articleId,
      search: request.query.search,
    }));
  });

  router.get("/article-variants/:variantId", async (request, reply) => {
    const payload = await resolveArticles().getArticleVariantDetail(String(request.params.variantId || ""));
    return payload ? reply.json(payload) : reply.status(404).json({ detail: "Article variant not found" });
  });

  router.use(createLocalLlmRouter());

  router.get("/clusters/:clusterId", async (request, reply) => {
    const cluster = await resolveClusters().getClusterById(String(request.params.clusterId));
    return cluster ? reply.json(cluster) : reply.status(404).json({ detail: "Cluster not found" });
  });

  router.use((error: unknown, _request: Request, reply: Response, _next: () => void) => sendError(reply, error));
  return router;
}
