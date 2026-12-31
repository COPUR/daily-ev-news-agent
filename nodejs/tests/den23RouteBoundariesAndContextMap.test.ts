import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { evaluateArchitectureBoundaries } from "../../scripts/check_architecture_boundaries.mjs";
import * as boundaryChecklistModule from "../../scripts/check_boundary_checklist.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CONFIG_PATH = path.join(REPO_ROOT, "nodejs", "config", "architecture-boundaries.json");
const ROUTES_DIR = path.join(REPO_ROOT, "nodejs", "src", "routes");

function loadBoundaryConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
}

function makeTempWorkspace(files: Record<string, string>) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "den23-boundaries-"));
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(tmpRoot, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf-8");
  }
  return tmpRoot;
}

describe("DEN-23 (DDD-EDA-029) route boundaries, guardrail bypass closure, and machine-readable context map", () => {
  it("forbids every HTTP route from importing mongoose, mongodb, or infrastructure/mongodb directly", () => {
    const routeFiles = fs.readdirSync(ROUTES_DIR).filter((name) => name.endsWith(".ts")).sort();
    expect(routeFiles.length).toBeGreaterThanOrEqual(15);

    const directHits: string[] = [];
    const importRegex = /(?:import|export)\s+[\s\S]*?from\s+["']([^"']+)["']|(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;
    for (const file of routeFiles) {
      const content = fs.readFileSync(path.join(ROUTES_DIR, file), "utf-8");
      for (const match of content.matchAll(importRegex)) {
        const spec = String(match[1] || match[2] || "").trim();
        if (spec === "mongoose" || spec === "mongodb" || spec.includes("infrastructure/mongodb")) {
          directHits.push(`${file} -> ${spec}`);
        }
      }
    }

    expect(directHits).toEqual([]);
  });

  it("closes all legacy route allowlist bypasses in architecture-boundaries.json and defines a complete machine-readable context map", () => {
    const config = loadBoundaryConfig();

    const routeInfraRule = (config.forbiddenCrossDomainImports ?? []).find(
      (rule: any) => rule.fromPrefix === "nodejs/src/routes/" && rule.toPrefix === "nodejs/src/infrastructure/mongodb/",
    );
    expect(routeInfraRule).toBeDefined();
    expect(routeInfraRule.allowedImporters ?? []).toEqual([]);

    const mongoosePolicy = (config.packageImportPolicies ?? []).find(
      (policy: any) => policy.packageName === "mongoose",
    );
    expect(mongoosePolicy).toBeDefined();
    expect(
      (mongoosePolicy.allowedImporters ?? []).filter((item: string) => item.startsWith("nodejs/src/routes/")),
    ).toEqual([]);

    const routeRepoAllowlist = (config.repositoryOwnershipRules ?? [])
      .flatMap((rule: any) => rule.allowedImporters ?? [])
      .filter((item: string) => item.startsWith("nodejs/src/routes/"));
    expect(routeRepoAllowlist).toEqual([]);

    expect(config.contextMap).toBeDefined();
    expect(config.contextMap.version).toBe(1);
    expect(Object.keys(config.contextMap.contexts ?? {}).length).toBeGreaterThanOrEqual(12);
    expect(Array.isArray(config.contextMap.collections)).toBe(true);
    expect(config.contextMap.collections.length).toBeGreaterThanOrEqual(57);

    const result = evaluateArchitectureBoundaries();
    expect(result.errors).toEqual([]);
    expect(result.summary.contextMapViolationCount).toBe(0);
    expect(result.summary.contextMapCollectionCount).toBe(config.contextMap.collections.length);
  });

  it("rejects synthetic route imports of infrastructure/mongodb (models, connection, repositories) and mongoose", () => {
    const config = loadBoundaryConfig();
    const tmpRoot = makeTempWorkspace({
      "nodejs/src/infrastructure/mongodb/models.ts": "export const ArticleModel = {};\n",
      "nodejs/src/infrastructure/mongodb/connection.ts": "export const pingDatabase = async () => ({ writablePrimary: true });\n",
      "nodejs/src/infrastructure/mongodb/passkeyRepository.ts": "export class MongoPasskeyRepository {}\n",
      "nodejs/src/routes/api.ts": [
        'import mongoose from "mongoose";',
        'import { ArticleModel } from "../infrastructure/mongodb/models.js";',
        "export const a = [mongoose, ArticleModel];",
      ].join("\n"),
      "nodejs/src/routes/health.ts": [
        'import { pingDatabase } from "../infrastructure/mongodb/connection.js";',
        "export const h = pingDatabase;",
      ].join("\n"),
      "nodejs/src/routes/passkeyAuth.ts": [
        'import { MongoPasskeyRepository } from "../infrastructure/mongodb/passkeyRepository.js";',
        "export const p = MongoPasskeyRepository;",
      ].join("\n"),
    });

    try {
      const result = evaluateArchitectureBoundaries({
        rootDir: tmpRoot,
        srcDir: path.join(tmpRoot, "nodejs", "src"),
        config,
      });

      expect(result.summary.packageImportPolicyViolationCount).toBeGreaterThanOrEqual(1);
      expect(result.summary.crossDomainViolationCount).toBeGreaterThanOrEqual(3);
      expect(result.errors.some((e: string) => e.includes("nodejs/src/routes/api.ts") && e.includes("mongoose"))).toBe(true);
      expect(result.errors.some((e: string) => e.includes("nodejs/src/routes/api.ts") && e.includes("models.ts"))).toBe(true);
      expect(result.errors.some((e: string) => e.includes("nodejs/src/routes/health.ts") && e.includes("connection.ts"))).toBe(true);
      expect(result.errors.some((e: string) => e.includes("nodejs/src/routes/passkeyAuth.ts") && e.includes("passkeyRepository.ts"))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("rejects cross-context persistence imports and unassigned, stale, or duplicate collections in the context map", () => {
    const config = loadBoundaryConfig();

    const crossContextRoot = makeTempWorkspace({
      "nodejs/src/infrastructure/mongodb/contentArticleRepository.ts": "export class MongoContentArticleRepository {}\n",
      "nodejs/src/services/newsletter/badCrossContext.ts": [
        'import { MongoContentArticleRepository } from "../../infrastructure/mongodb/contentArticleRepository.js";',
        "export const leak = MongoContentArticleRepository;",
      ].join("\n"),
    });
    try {
      const res = evaluateArchitectureBoundaries({
        rootDir: crossContextRoot,
        srcDir: path.join(crossContextRoot, "nodejs", "src"),
        config,
      });
      expect(res.summary.contextMapViolationCount).toBeGreaterThanOrEqual(1);
      expect(res.errors.some((e: string) => e.includes("newsletter/badCrossContext.ts"))).toBe(true);
    } finally {
      fs.rmSync(crossContextRoot, { recursive: true, force: true });
    }

    const driftRoot = makeTempWorkspace({
      "nodejs/src/infrastructure/mongodb/models.ts": [
        'import mongoose, { Schema } from "mongoose";',
        'const SourceSchema = new Schema({}, { collection: "sources" });',
        'const RogueSchema = new Schema({}, { collection: "rogue_collection" });',
        'export const SourceModel = mongoose.model("Source", SourceSchema);',
        'export const RogueModel = mongoose.model("Rogue", RogueSchema);',
      ].join("\n"),
    });
    try {
      const driftConfig = {
        ...config,
        contextMap: {
          version: 1,
          contexts: {
            source_acquisition: {
              kind: "core",
              servicePrefixes: ["nodejs/src/services/newsSources/"],
              persistenceModules: [],
            },
          },
          collections: [
            { model: "Source", collection: "sources", owner: "source_acquisition", role: "domain_authority" },
            { model: "Source", collection: "sources", owner: "unknown_context", role: "invalid_role" },
            { model: "Stale", collection: "stale_collection", owner: "source_acquisition", role: "domain_authority" },
          ],
        },
      };
      const res = evaluateArchitectureBoundaries({
        rootDir: driftRoot,
        srcDir: path.join(driftRoot, "nodejs", "src"),
        config: driftConfig,
      });
      expect(res.summary.contextMapViolationCount).toBeGreaterThanOrEqual(4);
      expect(res.errors.some((e: string) => e.includes("rogue_collection"))).toBe(true);
      expect(res.errors.some((e: string) => e.includes("stale_collection"))).toBe(true);
      expect(res.errors.some((e: string) => e.includes("unknown_context"))).toBe(true);
      expect(res.errors.some((e: string) => e.toLowerCase().includes("duplicate"))).toBe(true);
    } finally {
      fs.rmSync(driftRoot, { recursive: true, force: true });
    }
  });

  it("closes the ESM .js-to-.ts bypass in check_boundary_checklist.mjs and catches route repository imports", () => {
    const evaluateBoundaryChecklist = (boundaryChecklistModule as any).evaluateBoundaryChecklist;
    expect(typeof evaluateBoundaryChecklist).toBe("function");

    const realResult = evaluateBoundaryChecklist();
    expect(realResult.errors).toEqual([]);
    expect(realResult.summary.repositoryImportCount).toBeGreaterThan(0);
    expect(realResult.summary.routeRepositoryViolationCount).toBe(0);
    expect(realResult.summary.crossDomainRepositoryViolationCount).toBe(0);

    const tmpRoot = makeTempWorkspace({
      "nodejs/src/infrastructure/mongodb/models.ts": "export const SourceModel = {};\n",
      "nodejs/src/infrastructure/mongodb/passkeyRepository.ts": "export class MongoPasskeyRepository {}\n",
      "nodejs/src/routes/leaking.ts": [
        'import { SourceModel } from "../infrastructure/mongodb/models.js";',
        'import { MongoPasskeyRepository } from "../infrastructure/mongodb/passkeyRepository.js";',
        "export const x = [SourceModel, MongoPasskeyRepository];",
      ].join("\n"),
    });
    try {
      const bad = evaluateBoundaryChecklist({ rootDir: tmpRoot });
      expect(bad.summary.routeRepositoryViolationCount).toBeGreaterThanOrEqual(2);
      expect(bad.errors.some((e: string) => e.includes("nodejs/src/routes/leaking.ts"))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("invokes application ports in createPostsRouter without touching MongoDB", async () => {
    const { createPostsRouter } = await import("../src/routes/posts.js");
    const queryService = {
      getLatestDailyPost: vi.fn(async () => ({
        id: "post-1",
        postDate: "2026-12-31",
        items: [{ position: 1, articleId: "a1" }],
      })),
      getDailyPostByDate: vi.fn(async (postDate: string) => (
        postDate === "2026-12-31"
          ? { id: "post-1", postDate, items: [{ position: 1, articleId: "a1" }] }
          : null
      )),
      getOverviewStats: vi.fn(async () => ({ sources: 5, articles: 42, runs: 7, duplicates: 3 })),
    };

    const app = express();
    app.use((createPostsRouter as any)({ queryService }));

    const latest = await request(app).get("/posts/latest");
    expect(latest.status).toBe(200);
    expect(latest.body.id).toBe("post-1");
    expect(queryService.getLatestDailyPost).toHaveBeenCalledTimes(1);

    const byDate = await request(app).get("/posts/2026-12-31");
    expect(byDate.status).toBe(200);
    expect(byDate.body.postDate).toBe("2026-12-31");

    const missing = await request(app).get("/posts/1999-01-01");
    expect(missing.status).toBe(404);

    const stats = await request(app).get("/stats");
    expect(stats.status).toBe(200);
    expect(stats.body).toEqual({ sources: 5, articles: 42, runs: 7, duplicates: 3 });
  });

  it("invokes application ports in createSystemRouter without touching MongoDB", async () => {
    const { createSystemRouter } = await import("../src/routes/system.js");
    const service = {
      listLogsPage: vi.fn(async () => ({
        items: [{ step: "ingestion", level: "info" }],
        total: 1,
        limit: 50,
        offset: 0,
        sortBy: "ts",
        sortDir: "desc",
        hasMore: false,
      })),
      listRecentLogs: vi.fn(async () => [{ step: "ingestion", level: "info" }]),
      getMetrics: vi.fn(async () => ({ days: 7, articlesByDay: [], runsByDay: [] })),
      getRecoverySummary: vi.fn(async () => ({
        days: 7,
        recoveredSteps: 2,
        failedSteps: 0,
        totalRetryAttempts: 1,
        byStep: [],
      })),
    };

    const app = express();
    app.use((createSystemRouter as any)({ service }));

    expect((await request(app).get("/system/logs/page?limit=50")).status).toBe(200);
    expect((await request(app).get("/system/logs/recent?limit=10")).status).toBe(200);
    expect((await request(app).get("/system/metrics?days=7")).status).toBe(200);
    expect((await request(app).get("/system/recovery?days=7")).status).toBe(200);
    expect(service.listLogsPage).toHaveBeenCalledTimes(1);
    expect(service.listRecentLogs).toHaveBeenCalledTimes(1);
    expect(service.getMetrics).toHaveBeenCalledTimes(1);
    expect(service.getRecoverySummary).toHaveBeenCalledTimes(1);
  });

  it("is idempotent when re-running architecture and boundary evaluations consecutively", () => {
    const first = evaluateArchitectureBoundaries();
    const second = evaluateArchitectureBoundaries();
    expect(first.errors).toEqual([]);
    expect(second.errors).toEqual([]);
    expect(first.summary).toEqual(second.summary);
  });

  it("covers composition barrels and MongoDB query repositories for publishing, passkeyAuth, shortsPublishing, and pipelineRuns", async () => {
    const {
      ArticleModel,
      DailyPostModel,
      PipelineRunModel,
      SourceModel,
    } = await import("../src/infrastructure/mongodb/models.js");
    const { MongoPublishingQueryRepository } = await import("../src/infrastructure/mongodb/publishingQueryRepository.js");
    const { PublishingQueryService, publishingQueryService, publishingService } = await import("../src/services/publishing/index.js");
    const { defaultPasskeyAuthService } = await import("../src/services/passkeyAuth/index.js");
    const { createDefaultShortsPublishingService } = await import("../src/services/shortsPublishing/index.js");
    const { MongoPipelineRunsRepository } = await import("../src/infrastructure/mongodb/pipelineRunsRepository.js");
    const { env } = await import("../src/config/env.js");

    const prevAuthUser = env.INTERNAL_AUTH_USERNAME;
    const prevAllowedOrigins = env.INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS;
    const chain = <T,>(resolved: T) => {
      const obj: Record<string, any> = {
        sort: () => obj,
        skip: () => obj,
        limit: () => obj,
        select: () => obj,
        lean: async () => resolved,
      };
      return obj;
    };

    try {
      vi.spyOn(DailyPostModel, "findOne").mockImplementation((filter: any) =>
        chain(
          filter?.postDate === "1999-01-01"
            ? null
            : {
              _id: "dp-1",
              postDate: "2026-12-31",
              items: [
                { position: 2, articleId: "a2" },
                { position: 1, articleId: "a1" },
              ],
            },
        ) as any,
      );
      vi.spyOn(SourceModel, "countDocuments").mockResolvedValue(4 as any);
      vi.spyOn(ArticleModel, "countDocuments")
        .mockResolvedValueOnce(20 as any)
        .mockResolvedValueOnce(3 as any);
      vi.spyOn(PipelineRunModel, "countDocuments").mockResolvedValue(6 as any);

      const pubRepo = new MongoPublishingQueryRepository();
      const pubService = new PublishingQueryService(pubRepo);

      const latest = await pubService.getLatestDailyPost();
      expect(latest?.id).toBe("dp-1");
      expect(latest?.items.map((item) => item.position)).toEqual([1, 2]);
      expect(await pubService.getDailyPostByDate("2026-12-31")).toMatchObject({ id: "dp-1" });
      expect(await pubService.getDailyPostByDate("1999-01-01")).toBeNull();
      expect(await pubService.getDailyPostByDate("   ")).toBeNull();
      expect(await pubService.getOverviewStats()).toEqual({ sources: 4, articles: 20, runs: 6, duplicates: 3 });

      expect(publishingQueryService()).toBe(publishingQueryService());
      expect(publishingService()).toBe(publishingService());
      (env as any).INTERNAL_AUTH_USERNAME = "operator-test";
      (env as any).INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS = ["https://app.example.test"];
      expect(defaultPasskeyAuthService()).toBe(defaultPasskeyAuthService());
      expect(createDefaultShortsPublishingService()).toBeDefined();

      vi.spyOn(PipelineRunModel, "find").mockImplementation(() => chain([{ _id: "run-1", status: "success" }]) as any);
      const runsRepo = new MongoPipelineRunsRepository();
      for (const sortBy of ["startedAt", "finishedAt", "status", "id"]) {
        const page = await runsRepo.listRunsPage({ limit: 10, offset: 0, sortBy, sortDir: "asc" });
        expect(page.rows).toHaveLength(1);
        expect(page.total).toBe(6);
      }
    } finally {
      (env as any).INTERNAL_AUTH_USERNAME = prevAuthUser;
      (env as any).INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS = prevAllowedOrigins;
      vi.restoreAllMocks();
    }
  });

  it("covers ContentArticleApplicationService, MongoContentArticleRepository, and createApiRouter enrichment/status/error paths", async () => {
    const { ObjectId } = await import("mongodb");
    const { ArticleModel, DedupClusterModel, RawItemModel, SourceModel } = await import("../src/infrastructure/mongodb/models.js");
    const { MongoContentArticleRepository } = await import("../src/infrastructure/mongodb/contentArticleRepository.js");
    const { ContentArticleApplicationService, ContentInvariantError } = await import("../src/services/content/index.js");
    const { createApiRouter } = await import("../src/routes/api.js");

    const oid = new ObjectId().toString();
    const chain = <T,>(resolved: T) => {
      const obj: Record<string, any> = {
        sort: () => obj,
        skip: () => obj,
        limit: () => obj,
        select: () => obj,
        lean: async () => resolved,
      };
      return obj;
    };

    try {
      vi.spyOn(ArticleModel, "find").mockImplementation(() => chain([
        { _id: oid, sourceId: oid, title: "EV", url: "https://example.test/ev", topic: "EV", status: "new" },
      ]) as any);
      vi.spyOn(ArticleModel, "countDocuments").mockResolvedValue(1 as any);
      vi.spyOn(ArticleModel, "exists").mockResolvedValue({ _id: oid } as any);
      vi.spyOn(ArticleModel, "findById").mockImplementation(() => chain({
        _id: oid,
        sourceId: oid,
        rawItemId: oid,
        clusterId: oid,
        title: "EV",
        url: "https://example.test/ev",
        status: "new",
        variants: [{ id: "v1", language: "en", updatedAt: new Date("2026-12-30T00:00:00Z") }],
        relatedLinks: [],
      }) as any);
      vi.spyOn(ArticleModel, "findOne").mockImplementation(() => chain(null) as any);
      vi.spyOn(ArticleModel, "updateOne").mockResolvedValue({ matchedCount: 0 } as any);
      vi.spyOn(SourceModel, "findById").mockImplementation(() => chain({ _id: oid, name: "Src", config: {}, auth: null }) as any);
      vi.spyOn(RawItemModel, "findById").mockImplementation(() => chain({ _id: oid }) as any);
      vi.spyOn(DedupClusterModel, "findById").mockImplementation(() => chain({ _id: oid, primaryArticleId: oid, memberArticleIds: [oid] }) as any);

      const repo = new MongoContentArticleRepository();
      const enrichSpy = vi.fn(async () => undefined);
      const service = new ContentArticleApplicationService(repo, enrichSpy);

      for (const sortBy of ["createdAt", "publishedAt", "id", "jargonScore", "is2026Trend"]) {
        const page = await service.listArticlesPage({ sortBy, sortDir: "asc", includeAllDates: true, trendPack: "pack1" });
        expect(page.items).toHaveLength(1);
        expect(page.effectiveWindowUtc).toBeNull();
      }

      expect(await service.enrichSingleArticle("not-an-oid")).toBeNull();
      const enriched = await service.enrichSingleArticle(oid);
      expect(enriched?.article.id).toBe(oid);
      expect(enrichSpy).toHaveBeenCalledWith(oid);

      const backfill = await service.backfillArticleEnrichment({ days: 2, limit: 5, concurrency: 2 });
      expect(backfill.attempted).toBe(1);
      expect(backfill.filled).toBe(1);

      expect(await repo.countEnrichmentProgress([])).toEqual({ filled: 0, factsFilled: 0 });
      expect(await repo.findArticleSummaryById("not-an-oid")).toBeNull();
      expect(await service.getArticleVariantDetail("missing-v")).toBeNull();

      await expect(service.patchArticleStatus(oid, "selected" as any)).rejects.toBeInstanceOf(ContentInvariantError);

      // Cover createApiRouter endpoints via injected application ports (zero MongoDB access)
      const contentPort = {
        listArticlesPage: vi.fn(async () => ({ items: [], total: 0, limit: 10, offset: 0, sortBy: "createdAt", sortDir: "desc", hasMore: false, effectiveWindowUtc: null })),
        getArticleDetail: vi.fn(async () => null),
        enrichSingleArticle: vi.fn(async (id: string) => (id === "ok" ? { article: { id } } : null)),
        backfillArticleEnrichment: vi.fn(async () => ({ attempted: 2, filled: 2, factsFilled: 2, stillMissing: 0, stillMissingFacts: 0, windowUtc: { startDate: "2026-12-30", endDate: "2026-12-31" } })),
        patchArticleStatus: vi.fn(async (id: string) => {
          if (id === "conflict") throw new ContentInvariantError("Invalid transition", [{ code: "invalid_status", message: "bad" }] as any);
          if (id === "boom") throw new Error("unexpected_status_error");
          return null;
        }),
        listArticleVariantsPage: vi.fn(async () => ({ items: [], total: 0, limit: 10, offset: 0, sortBy: "updatedAt", sortDir: "desc", hasMore: false })),
        getArticleVariantDetail: vi.fn(async () => null),
      };
      const clusterPort = {
        getClusterById: vi.fn(async () => null),
      };
      const app = express();
      app.use(express.json());
      app.use(createApiRouter({ contentArticles: contentPort as any, dedupClusters: clusterPort as any }));

      expect((await request(app).post("/articles/ok/enrich")).status).toBe(200);
      expect((await request(app).post("/articles/missing/enrich")).status).toBe(404);
      expect((await request(app).post("/articles/enrich/backfill").send({ days: 1, limit: 5, concurrency: 1 })).status).toBe(200);
      expect((await request(app).patch("/articles/conflict/status").send({ status: "published" })).status).toBe(409);
      expect((await request(app).patch("/articles/missing/status").send({ status: "selected" })).status).toBe(404);
      expect((await request(app).get("/article-variants/missing")).status).toBe(404);
      expect((await request(app).get("/clusters/missing")).status).toBe(404);
      expect((await request(app).patch("/articles/boom/status").send({ status: "selected" })).status).toBe(400);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("covers LocalLlmWorkspaceService and MongoLocalLlmWorkspaceRepository validation, pagination, and error paths", async () => {
    const { ObjectId } = await import("mongodb");
    const { ArticleModel, LocalLlmChatSessionModel, LocalLlmPromptRunModel } = await import("../src/infrastructure/mongodb/models.js");
    const { MongoLocalLlmWorkspaceRepository } = await import("../src/infrastructure/mongodb/localLlmWorkspaceRepository.js");
    const { LocalLlmWorkspaceService, LocalLlmWorkspaceError } = await import("../src/services/localLlmWorkspace/index.js");
    const { llmGatewayService } = await import("../src/services/llmGateway/index.js");
    const { env } = await import("../src/config/env.js");

    const oid = new ObjectId().toString();
    const chain = <T,>(resolved: T) => {
      const obj: Record<string, any> = {
        sort: () => obj,
        skip: () => obj,
        limit: () => obj,
        select: () => obj,
        lean: async () => resolved,
      };
      return obj;
    };

    const prevLocalUrl = env.LOCAL_LLM_BASE_URL;
    const prevLocalModel = env.LOCAL_LLM_MODEL;
    const prevHfKey = env.HUGGINGFACE_API_KEY;
    const prevHfModel = env.HUGGINGFACE_MODEL_ID;
    try {
      (env as any).LOCAL_LLM_BASE_URL = "http://127.0.0.1:11434";
      (env as any).LOCAL_LLM_MODEL = "llama3.1:8b";
      (env as any).HUGGINGFACE_API_KEY = "";
      (env as any).HUGGINGFACE_MODEL_ID = "hf-model-test";

      vi.spyOn(ArticleModel, "findById").mockImplementation(() => chain({
        _id: oid,
        title: "Solid State EV Battery",
        url: "https://example.test/battery",
        publishedAt: new Date("2026-12-30T00:00:00Z"),
        topic: "BATTERY",
        language: "en",
        summary: "Summary text",
        extractedFacts: { density: "500Wh/kg" },
        entities: { companies: ["Acme"] },
        fullText: "Full article body text",
      }) as any);
      vi.spyOn(LocalLlmPromptRunModel, "find").mockImplementation(() => chain([
        { id: "r1", ownerId: "owner-1", responseText: "ok", articleSnapshot: null },
      ]) as any);
      vi.spyOn(LocalLlmPromptRunModel, "countDocuments").mockResolvedValue(1 as any);
      vi.spyOn(LocalLlmPromptRunModel, "findOne")
        .mockImplementationOnce(() => chain({ id: "r1", ownerId: "owner-1", request: { token: "x" }, response: {}, articleSnapshot: null }) as any)
        .mockImplementationOnce(() => chain(null) as any);
      vi.spyOn(LocalLlmPromptRunModel, "create").mockResolvedValue({
        get: (key: string) => (key === "id" ? "r-err-1" : new Date("2026-12-30T00:00:00Z")),
      } as any);
      vi.spyOn(LocalLlmChatSessionModel, "find")
        .mockImplementationOnce(() => chain([{ id: "s1", ownerId: "owner-1", articleSnapshot: null }]) as any)
        .mockImplementationOnce(() => chain([]) as any);
      vi.spyOn(LocalLlmChatSessionModel, "countDocuments").mockResolvedValue(1 as any);
      vi.spyOn(LocalLlmChatSessionModel, "aggregate").mockResolvedValue([{ _id: "s1", count: 2 }] as any);
      vi.spyOn(LocalLlmChatSessionModel, "findOne")
        .mockImplementationOnce(() => chain({ id: "s1", ownerId: "owner-1", articleContext: "ctx", messages: [{ role: "user", content: "hi" }], articleSnapshot: null }) as any)
        .mockImplementationOnce(() => chain(null) as any);
      vi.spyOn(LocalLlmChatSessionModel, "findOneAndUpdate").mockImplementation(() => chain(null) as any);

      const repo = new MongoLocalLlmWorkspaceRepository();
      const service = new LocalLlmWorkspaceService(repo);

      expect(await repo.findArticleById("not-an-oid")).toBeNull();
      expect((await repo.findArticleById(oid))?.title).toBe("Solid State EV Battery");

      const runsPage = await service.listPromptRunsPage({
        ownerId: "owner-1",
        articleId: oid,
        status: "success",
        sortBy: "durationMs",
        sortDir: "asc",
      });
      expect(runsPage.items).toHaveLength(1);
      expect((runsPage.items[0] as any).ownerId).toBeUndefined();

      expect((await service.getPromptRunById("r1", "owner-1"))?.run.id).toBe("r1");
      expect(await service.getPromptRunById("missing", "owner-1")).toBeNull();

      const sessionsPage = await service.listChatSessionsPage({ ownerId: "owner-1", articleId: oid, sortBy: "createdAt", sortDir: "asc" });
      expect(sessionsPage.items[0].messageCount).toBe(2);
      const emptySessionsPage = await service.listChatSessionsPage({ ownerId: "owner-1" });
      expect(emptySessionsPage.items).toEqual([]);

      expect((await service.getChatSessionById("s1", "owner-1"))?.session.id).toBe("s1");
      expect(await service.getChatSessionById("missing", "owner-1")).toBeNull();

      expect(await service.postChatMessage({
        sessionId: "missing",
        ownerId: "owner-1",
        body: { content: "hello" },
        runGuarded: (fn) => fn(),
      })).toBeNull();

      // Validation errors
      await expect(service.runPrompt({ ownerId: "owner-1", body: { apiKey: "secret", userPrompt: "hi" }, runGuarded: (fn) => fn() })).rejects.toBeInstanceOf(LocalLlmWorkspaceError);
      await expect(service.runPrompt({ ownerId: "owner-1", body: { userPrompt: "hi", provider: "bad" }, runGuarded: (fn) => fn() })).rejects.toBeInstanceOf(LocalLlmWorkspaceError);
      await expect(service.runPrompt({ ownerId: "owner-1", body: { userPrompt: "hi", temperature: 9 }, runGuarded: (fn) => fn() })).rejects.toBeInstanceOf(LocalLlmWorkspaceError);
      await expect(service.runPrompt({ ownerId: "owner-1", body: { userPrompt: "hi", maxTokens: 0 }, runGuarded: (fn) => fn() })).rejects.toBeInstanceOf(LocalLlmWorkspaceError);
      await expect(service.runPrompt({ ownerId: "owner-1", body: { userPrompt: 123 as any }, runGuarded: (fn) => fn() })).rejects.toBeInstanceOf(LocalLlmWorkspaceError);

      // HuggingFace missing API key -> 400 error run stored
      const hfMissing = await service.runPrompt({
        ownerId: "owner-1",
        body: { userPrompt: "hello", provider: "huggingface", articleId: oid, includeArticleContext: true, systemPrompt: "sys" },
        runGuarded: (fn) => fn(),
      });
      expect(hfMissing.statusCode).toBe(400);
      expect(hfMissing.payload.code).toBe("hf_api_key_missing");

      // Local ECONNREFUSED -> 503
      vi.spyOn(llmGatewayService, "runChat").mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:11434"));
      const unreachable = await service.runPrompt({
        ownerId: "owner-1",
        body: { userPrompt: "hello", provider: "local", store: false },
        runGuarded: (fn) => fn(),
      });
      expect(unreachable.statusCode).toBe(503);
      expect(unreachable.payload.code).toBe("local_llm_unreachable");
    } finally {
      (env as any).LOCAL_LLM_BASE_URL = prevLocalUrl;
      (env as any).LOCAL_LLM_MODEL = prevLocalModel;
      (env as any).HUGGINGFACE_API_KEY = prevHfKey;
      (env as any).HUGGINGFACE_MODEL_ID = prevHfModel;
      vi.restoreAllMocks();
    }
  });
});
