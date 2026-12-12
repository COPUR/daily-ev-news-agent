import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import {
  AiHarnessRunModel,
  ArticleModel,
  PipelineLogModel,
  PipelineRunModel,
  PostedNewsModel,
  RawItemModel,
} from "../src/infrastructure/mongodb/models.js";
import { MongoBusinessIntelligenceReadRepository } from "../src/infrastructure/mongodb/businessIntelligenceReadRepository.js";
import { createSystemRouter } from "../src/routes/system.js";
import { createConfiguredDedupAiJudge } from "../src/services/dedupEngine/aiJudge.js";
import { llmGatewayService } from "../src/services/llmGateway/index.js";
import { XPostAgentError, XPostRewriteAgent } from "../src/services/newsPublishing/agent.js";
import { MongooseNewsPublishingRepository } from "../src/services/newsPublishing/mongooseAdapter.js";
import { env } from "../src/config/env.js";

function chainQuery<T>(resolved: T) {
  const chain: Record<string, any> = {
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    select: () => chain,
    session: () => chain,
    lean: async () => resolved,
    then: (onFulfilled: any, onRejected: any) => Promise.resolve(resolved).then(onFulfilled, onRejected),
  };
  return chain;
}

describe("DEN-53 routes, adapters, and AI judge coverage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("covers /system/logs/page, /system/logs/recent, /system/metrics, and /system/recovery", async () => {
    const validOid = new ObjectId().toString();
    vi.spyOn(PipelineLogModel, "find").mockImplementation(() => chainQuery([{ step: "ingest", level: "info" }]) as any);
    vi.spyOn(PipelineLogModel, "countDocuments").mockResolvedValue(1 as any);
    vi.spyOn(ArticleModel, "aggregate").mockResolvedValue([
      {
        byDay: [{ _id: new Date().toISOString().slice(0, 10), count: 3 }],
        topics: [{ _id: "EV", count: 3 }],
        statuses: [{ _id: "published", count: 2 }],
      },
    ] as any);
    vi.spyOn(PipelineRunModel, "aggregate").mockResolvedValue([
      {
        byDay: [
          { _id: { day: new Date().toISOString().slice(0, 10), status: "success" }, count: 1 },
          { _id: { day: new Date().toISOString().slice(0, 10), status: "partial" }, count: 1 },
          { _id: { day: new Date().toISOString().slice(0, 10), status: "failed" }, count: 1 },
        ],
        recovery: [{ recoveredSteps: 2, failedSteps: 1, totalRetryAttempts: 3 }],
      },
    ] as any);
    vi.spyOn(PipelineLogModel, "aggregate").mockResolvedValue([{ _id: "info", count: 4 }] as any);
    vi.spyOn(AiHarnessRunModel, "aggregate").mockResolvedValue([
      {
        statuses: [{ _id: "completed", count: 2 }],
        providers: [{ _id: "ollama", count: 2 }],
        completed: [{ average: 123.6 }],
        total: [{ count: 2 }],
      },
    ] as any);
    vi.spyOn(PipelineRunModel, "find").mockImplementation(() =>
      chainQuery([
        {
          summary: {
            recovery: {
              recoveredSteps: 1,
              failedSteps: 1,
              totalRetryAttempts: 2,
              events: [
                { step: "ingest", attempts: 2, status: "recovered" },
                { step: "enrich", attempts: 3, status: "failed" },
              ],
            },
          },
        },
      ]) as any,
    );

    const app = express();
    app.use(createSystemRouter());

    const pageRes = await request(app).get(`/system/logs/page?runId=r1&level=info&step=ingest&sourceId=${validOid}&sortBy=level&sortDir=asc`);
    expect(pageRes.status).toBe(200);
    expect(pageRes.body.total).toBe(1);

    const recentRes = await request(app).get(`/system/logs/recent?runId=r1&level=info&step=ingest&sourceId=${validOid}`);
    expect(recentRes.status).toBe(200);

    const metricsRes = await request(app).get("/system/metrics?days=7");
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.body.editorialHarness.averageCompletedDurationMs).toBe(124);

    const recRes = await request(app).get("/system/recovery?days=7");
    expect(recRes.status).toBe(200);
    expect(recRes.body.recoveredSteps).toBe(1);
    expect(recRes.body.byStep.length).toBe(2);
  });

  it("covers createPlatformAdminRouter success and error paths", async () => {
    const fakeService = {
      authenticate: vi.fn().mockResolvedValue({ token: "ok" }),
      logout: vi.fn().mockResolvedValue({ ok: true }),
      authorizeBusinessRequest: vi.fn().mockResolvedValue({ actor: "biz" }),
      publicSetupReadiness: vi.fn().mockResolvedValue({ ready: true }),
      authorizeSecretAdminAccess: vi.fn().mockResolvedValue(undefined),
      authTokenSessionPolicy: vi.fn().mockReturnValue({ ttl: 300 }),
      listSchedulerJobsOverview: vi.fn().mockReturnValue({ jobs: [] }),
      updateSchedulerJob: vi.fn().mockReturnValue({ updated: true }),
      runSchedulerJob: vi.fn().mockResolvedValue({ triggered: true }),
      listConfig: vi.fn().mockReturnValue({ items: [] }),
      updateConfig: vi.fn().mockReturnValue({ updated: true }),
      listSecrets: vi.fn().mockResolvedValue({ items: [] }),
      setSecret: vi.fn().mockResolvedValue({ set: true }),
      clearSecret: vi.fn().mockResolvedValue({ cleared: true }),
    };

    vi.doMock("../src/services/platformAdmin/index.js", () => ({
      platformAdminService: () => fakeService,
    }));
    const { createPlatformAdminRouter } = await import("../src/routes/platformAdmin.js");
    const app = express();
    app.use(express.json());
    app.use(createPlatformAdminRouter());

    expect((await request(app).post("/authenticate").send({ username: "u", password: "p" })).status).toBe(200);
    expect((await request(app).post("/logout")).status).toBe(200);
    expect((await request(app).get("/business")).status).toBe(200);
    expect((await request(app).get("/system/setup-readiness")).status).toBe(200);
    expect((await request(app).get("/auth/policy")).status).toBe(200);
    expect((await request(app).get("/scheduler/jobs")).status).toBe(200);
    expect((await request(app).put("/scheduler/jobs/ingest").send({ enabled: true })).status).toBe(200);
    expect((await request(app).post("/scheduler/jobs/ingest/run")).status).toBe(200);
    expect((await request(app).get("/system/config")).status).toBe(200);
    expect((await request(app).put("/system/config/LOG_LEVEL").send({ value: "info" })).status).toBe(200);
    expect((await request(app).get("/system/secrets")).status).toBe(200);
    expect((await request(app).put("/system/secrets/X_KEY").send({ value: "v" })).status).toBe(200);
    expect((await request(app).delete("/system/secrets/X_KEY")).status).toBe(200);

    fakeService.authorizeSecretAdminAccess.mockRejectedValue(Object.assign(new Error("forbidden"), { statusCode: 403 }));
    expect((await request(app).get("/system/secrets")).status).toBe(403);
    expect((await request(app).put("/system/config/LOG_LEVEL").send({ value: "bad" })).status).toBe(403);
    expect((await request(app).delete("/system/secrets/X_KEY")).status).toBe(403);
    vi.doUnmock("../src/services/platformAdmin/index.js");
  });

  it("covers createCpoPricingEngineRouter endpoints and error handling", async () => {
    const fakeService = {
      getStoreStats: vi.fn().mockResolvedValue({ records: 2 }),
      supportedCpos: vi.fn().mockReturnValue(["zes", "esarj"]),
      getSchemaDescriptor: vi.fn().mockReturnValue({ version: 1 }),
      listCpos: vi.fn().mockResolvedValue([{ cpoKey: "zes" }]),
      listSourceConfigs: vi.fn().mockResolvedValue([{ cpoKey: "zes" }]),
      upsertSourceConfig: vi.fn().mockResolvedValue({ cpoKey: "zes" }),
      toggleSourceConfig: vi.fn().mockResolvedValue({ cpoKey: "zes", enabled: false }),
      buildPipelinePlan: vi.fn().mockResolvedValue({ tenants: [], jobs: [] }),
      getLatestByCpo: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ cpoKey: "zes" }),
      getHistoryByCpo: vi.fn().mockResolvedValue([]),
      getLatestComparisonByCpo: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ diff: 0 }),
      listNotifications: vi.fn().mockResolvedValue([]),
      acknowledgeNotification: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ id: "n1" }),
      reviewSingle: vi.fn().mockResolvedValue({ status: "ok", review: { lines: [1] }, invariantViolations: [], notifications: [] }),
      reviewBatch: vi.fn().mockResolvedValue({ reviewed: 1 }),
      buildLatestResults: vi.fn().mockResolvedValue([]),
    };
    const mockOrchestratorRun = vi.fn().mockResolvedValue({ ok: true });
    const mockRunSources = vi.fn().mockResolvedValue({ runId: "r1" });

    vi.doMock("../src/services/cpoPricingEngine/service.js", () => ({ cpoPricingEngineService: fakeService }));
    vi.doMock("../src/services/cpoPricingEngine/tenantOrchestrator.js", () => ({
      CpoPricingTenantOrchestrator: class { run = mockOrchestratorRun; },
    }));
    vi.doMock("../src/services/cpoPricingEngine/pipelineSourcesRunner.js", () => ({
      runCpoPipelineFromSourceConfigs: mockRunSources,
    }));

    const { createCpoPricingEngineRouter } = await import("../src/routes/cpoPricingEngine.js");
    const app = express();
    app.use(express.json());
    app.use(createCpoPricingEngineRouter());

    expect((await request(app).get("/health")).status).toBe(200);
    expect((await request(app).get("/schema")).status).toBe(200);
    expect((await request(app).get("/scaling")).status).toBe(200);
    expect((await request(app).get("/cpos")).status).toBe(200);
    expect((await request(app).get("/source-configs?tenantId=t1&includeDisabled=false")).status).toBe(200);
    expect((await request(app).put("/source-configs/zes").send({ cpoName: "ZES" })).status).toBe(200);
    expect((await request(app).post("/source-configs/zes/toggle?enabled=false")).status).toBe(200);
    expect((await request(app).get("/pipeline/sources/plan?tenantIds=t1&cpoKeys=zes")).status).toBe(200);
    expect((await request(app).get("/cpos/zes/latest")).status).toBe(404);
    expect((await request(app).get("/cpos/zes/latest")).status).toBe(200);
    expect((await request(app).get("/cpos/zes/history?limit=10")).status).toBe(200);
    expect((await request(app).get("/cpos/zes/comparison/latest")).status).toBe(404);
    expect((await request(app).get("/cpos/zes/comparison/latest")).status).toBe(200);
    expect((await request(app).get("/notifications?cpoKey=zes&includeAcknowledged=true")).status).toBe(200);
    expect((await request(app).post("/notifications/n1/ack")).status).toBe(404);
    expect((await request(app).post("/notifications/n1/ack")).status).toBe(200);
    expect((await request(app).post("/cpos/zes/review").send({ persist: false })).status).toBe(200);
    expect((await request(app).post("/review/batch").send({ cpoKeys: ["zes"] })).status).toBe(200);
    expect((await request(app).post("/pipeline/tenants/run").send({ tenants: [] })).status).toBe(200);
    expect((await request(app).post("/pipeline/sources/run").send({ tenantIds: ["t1"] })).status).toBe(200);
    expect((await request(app).get("/results/latest?cpoKeys=zes")).status).toBe(200);

    fakeService.reviewSingle.mockRejectedValue(Object.assign(new Error("boom"), { statusCode: 422 }));
    expect((await request(app).post("/cpos/zes/review").send({})).status).toBe(422);

    vi.doUnmock("../src/services/cpoPricingEngine/service.js");
    vi.doUnmock("../src/services/cpoPricingEngine/tenantOrchestrator.js");
    vi.doUnmock("../src/services/cpoPricingEngine/pipelineSourcesRunner.js");
  });

  it("covers createConfiguredDedupAiJudge and XPostRewriteAgent", async () => {
    const prevProvider = env.DEDUP_AI_PROVIDER;
    try {
      (env as any).DEDUP_AI_PROVIDER = "none";
      expect(createConfiguredDedupAiJudge()).toBeNull();

      (env as any).DEDUP_AI_PROVIDER = "ollama";
      vi.spyOn(llmGatewayService, "runChat")
        .mockResolvedValueOnce({
          content: 'prefix {"decision":"duplicate","confidence":0.91,"reason":"Same hf_secret1234567890 event"}',
          model: "qwen",
          provider: "ollama",
        } as any);

      const judge = createConfiguredDedupAiJudge()!;
      const cand: any = { id: "a1", title: "T", normalizedUrl: "https://example.com/a?x=1", publishedAt: new Date(), content: "Body" };
      const prim: any = { id: "a2", title: "T2", normalizedUrl: "https://example.com/b", publishedAt: null, content: "Body2" };
      const det: any = { rule: "r1", verdict: "ambiguous", score: 0.5, strongSignals: [], weakSignals: [], metrics: {} };

      const adjudicated = await judge({ candidate: cand, primary: prim, deterministic: det });
      expect(adjudicated.verdict).toBe("duplicate");
      expect(adjudicated.reason).toContain("[REDACTED_TOKEN]");

      vi.spyOn(llmGatewayService, "runChat").mockResolvedValueOnce({ content: "not json", model: "qwen", provider: "ollama" } as any);
      await expect(judge({ candidate: cand, primary: prim, deterministic: det })).rejects.toThrow("dedup_ai_invalid_json_response");
    } finally {
      (env as any).DEDUP_AI_PROVIDER = prevProvider;
    }

    const agent = new XPostRewriteAgent({ localOnly: true, localModel: "qwen" });
    await expect(agent.rewrite({
      documentId: "d1", collectionId: "c1", articleId: "a1", language: "tr",
      title: "Bad mail test@example.com", summary: "s", fullText: null, extractedFacts: null, entities: null,
      topic: "EV", url: "https://example.com/ev", publishedAt: null, rawPayload: null,
    })).rejects.toThrow(XPostAgentError);

    vi.spyOn(llmGatewayService, "runChat")
      .mockResolvedValueOnce({ content: JSON.stringify({ text: "Taslak haber https://example.com/ev" }), model: "qwen", provider: "ollama", policyAudit: {} } as any)
      .mockResolvedValueOnce({
        content: JSON.stringify({ text: "Temiz EV ozeti https://example.com/ev" }),
        model: "qwen",
        provider: "ollama",
        policyAudit: { policyVersion: "v1", decision: "allow" },
      } as any);
    const rewritten = await agent.rewrite({
      documentId: "d1", collectionId: "c1", articleId: "a1", language: "en",
      title: "BYD launches new battery", summary: "Details on battery.", fullText: "BYD announced a new battery.",
      extractedFacts: { battery: "LFP" }, entities: { company: ["BYD"] }, topic: "EV",
      url: "https://example.com/ev", publishedAt: null, rawPayload: null,
    });
    expect(rewritten.text).toContain("https://example.com/ev");
    expect(rewritten.provider).toBe("ollama");
  });

  it("covers MongoBusinessIntelligenceReadRepository and MongooseNewsPublishingRepository", async () => {
    const oid = new ObjectId();
    const fakeDb: any = {
      collection(name: string) {
        if (name === "articles") {
          return {
            find: () => ({ sort: () => ({ skip: () => ({ limit: () => ({ toArray: async () => [{ _id: oid, sourceId: oid, title: "EV", url: "https://example.com", summary: "Sum", publishedAt: new Date(), language: "en", topic: "EV", status: "new", tags: ["ev"] }] }) }) }), toArray: async () => [{ _id: oid, sourceId: oid, title: "EV", url: "https://example.com", summary: "Sum" }] }),
            countDocuments: async () => 1,
          };
        }
        if (name === "sources") {
          return { find: () => ({ toArray: async () => [{ _id: oid, name: "CleanTechnica" }] }) };
        }
        if (name === "daily_posts") {
          return {
            findOne: async () => ({
              _id: oid, postDate: "2026-12-12", headline: "Daily", contentText: "Body",
              generatedBy: "pipeline", items: [{ position: 1, articleId: oid.toString() }], createdAt: new Date(),
            }),
          };
        }
        if (name === "newsletter_documents") {
          return {
            findOne: async () => ({
              status: "ready",
              pipelineRunId: "run_1",
              document: { newsletter: { news_collections: [{ language_variants: [{ language: "tr", headline: "TR Baslik", content_text: "TR Ozet" }] }] } },
            }),
          };
        }
        return {
          findOne: async () => ({
            _id: "run_1", trigger: "manual", status: "success", startedAt: new Date(), finishedAt: new Date(), durationMs: 500,
            itemsIngested: 5, itemsNormalized: 5, duplicatesCount: 1, selectedCount: 2, errorsCount: 0,
            summary: { sources: [{ sourceId: "s1", sourceName: "Src", fetched: 5, ingested: 5, signalAcceptedCount: 4, signalRejectedCount: 1 }] },
          }),
        };
      },
    };
    const biRepo = new MongoBusinessIntelligenceReadRepository(fakeDb);
    const search = await biRepo.searchNews({ publishedFrom: new Date(0), publishedToExclusive: new Date(), query: "ev", topic: "EV" as any, limit: 10, offset: 0 });
    expect(search.total).toBe(1);
    const brief = await biRepo.getDailyBrief({ postDate: "2026-12-12", language: "tr" });
    expect(brief?.headline).toBe("TR Baslik");
    const report = await biRepo.getPipelineReport({ runId: null, postDate: "2026-12-12" });
    expect(report?.counts.signalAccepted).toBe(4);

    const row = {
      id: "pn_1", dedupeKey: "dk_1", newsletterDocumentId: "doc_1", collectionId: "col_1",
      articleId: oid.toString(), language: "tr", sourceTitle: "T", sourceUrl: "https://example.com",
      rewrittenText: "Txt", contentHash: "h1", agentProvider: "ollama", agentModel: "qwen",
      agentMode: "text", status: "posting", approvalHistory: [],
    };
    vi.spyOn(PostedNewsModel, "findOne").mockImplementation(() => chainQuery(row) as any);
    vi.spyOn(PostedNewsModel, "create").mockResolvedValue({ toObject: () => row } as any);
    vi.spyOn(PostedNewsModel, "findOneAndUpdate").mockImplementation(() => chainQuery({ ...row, status: "dry_run" }) as any);
    vi.spyOn(PostedNewsModel, "find").mockImplementation(() => chainQuery([row]) as any);
    vi.spyOn(PostedNewsModel, "countDocuments").mockResolvedValue(1 as any);
    vi.spyOn(ArticleModel, "findById").mockImplementation(() => chainQuery({ _id: oid, title: "T", summary: "S", url: "https://example.com", language: "tr", variants: [] }) as any);
    vi.spyOn(RawItemModel, "findById").mockImplementation(() => chainQuery(null) as any);

    const npRepo = new MongooseNewsPublishingRepository();
    expect((await npRepo.findByDedupeKey("dk_1"))?.id).toBe("pn_1");
    expect((await npRepo.findById("pn_1"))?.id).toBe("pn_1");
    const listed = await npRepo.list({ documentId: "doc_1", limit: 10, offset: 0 });
    expect(listed.total).toBe(1);
    await npRepo.markDryRun("pn_1", { mode: "dry-run", posted: false, id: "dr_1", rendered: "Txt", wouldPostTo: "@x", ts: new Date().toISOString() }, { action: "approve_and_publish_x", actor: "op", account: "x", confirmedAt: new Date().toISOString() });
    await npRepo.markPosted("pn_1", { tweetId: "tw1", url: "https://x.com/i/status/1", postedAt: new Date().toISOString() });
    await npRepo.markFailed("pn_1", "failed", "err hf_secret1234567890");
    await npRepo.reactivateFailed("pn_1");
  });

  it("covers createApiRouter articles, variants, and clusters endpoints", async () => {
    const oid = new ObjectId();
    const { SourceModel, DedupClusterModel } = await import("../src/infrastructure/mongodb/models.js");
    vi.spyOn(ArticleModel, "find").mockImplementation(() => chainQuery([
      {
        _id: oid, sourceId: oid, rawItemId: oid, clusterId: oid,
        title: "EV", url: "https://example.com/ev", topic: "EV", status: "new",
        embedding: [1, 2], variants: [], relatedLinks: [],
      },
    ]) as any);
    vi.spyOn(ArticleModel, "countDocuments").mockResolvedValue(1 as any);
    vi.spyOn(ArticleModel, "findById").mockImplementation(() => chainQuery({
      _id: oid, sourceId: oid, rawItemId: oid, clusterId: oid,
      title: "EV", url: "https://example.com/ev", topic: "EV", status: "new",
      variants: [{ id: "v1", language: "tr", updatedAt: new Date(), request: {}, response: {} }],
      relatedLinks: [],
    }) as any);
    vi.spyOn(ArticleModel, "findOne").mockImplementation(() => chainQuery({
      _id: oid, sourceId: oid, title: "EV", url: "https://example.com/ev",
      variants: [{ id: "v1", language: "tr", updatedAt: new Date(), request: {}, response: {} }],
    }) as any);
    vi.spyOn(ArticleModel, "aggregate").mockResolvedValue([
      {
        items: [{ variant: { id: "v1", language: "tr" }, article: { id: oid.toString(), title: "EV" } }],
        total: [{ count: 1 }],
      },
    ] as any);
    vi.spyOn(ArticleModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    vi.spyOn(SourceModel, "findById").mockImplementation(() => chainQuery({ _id: oid, name: "Src", config: {}, auth: { token: "x" } }) as any);
    vi.spyOn(RawItemModel, "findById").mockImplementation(() => chainQuery({ _id: oid, rawPayload: {} }) as any);
    vi.spyOn(DedupClusterModel, "findById").mockImplementation(() => chainQuery({ _id: oid, primaryArticleId: oid, memberArticleIds: [oid] }) as any);

    const { createApiRouter } = await import("../src/routes/api.js");
    const app = express();
    app.use(express.json());
    app.use(createApiRouter());

    expect((await request(app).get(`/articles/page?topic=EV&hideDuplicates=true&search=EV&sourceId=${oid.toString()}&trendPack=fast,scale&is2026Trend=true&jargonMin=1&jargonMax=5&sortBy=jargonScore&sortDir=asc`)).status).toBe(200);
    expect((await request(app).get(`/articles/${oid.toString()}`)).status).toBe(200);
    expect((await request(app).get("/articles/not-an-oid")).status).toBe(404);
    expect((await request(app).patch(`/articles/${oid.toString()}/status`).send({ status: "selected" })).status).toBe(200);
    expect((await request(app).get(`/article-variants/page?language=tr&articleId=${oid.toString()}&search=EV&sortBy=articlePublishedAt&sortDir=asc`)).status).toBe(200);
    expect((await request(app).get("/article-variants/v1")).status).toBe(200);
    expect((await request(app).get(`/clusters/${oid.toString()}`)).status).toBe(200);
    expect((await request(app).get("/clusters/bad-id")).status).toBe(404);
  });

  it("covers CatalogMongooseAdapter outbox, product query, import, migrate, and rollback", async () => {
    const models = await import("../src/infrastructure/mongodb/models.js");
    const conn = await import("../src/infrastructure/mongodb/connection.js");
    const { CatalogMongooseAdapter } = await import("../src/services/catalog/mongooseAdapter.js");

    vi.spyOn(conn, "withMongoTransaction").mockImplementation(async (fn: any) => fn({}));
    vi.spyOn(models.CatalogVendorModel, "updateOne").mockResolvedValue({} as any);
    vi.spyOn(models.CatalogCategoryModel, "updateOne").mockResolvedValue({} as any);
    vi.spyOn(models.CatalogCategoryModel, "countDocuments").mockImplementation(() => chainQuery(2) as any);
    vi.spyOn(models.CatalogWarehouseModel, "updateOne").mockResolvedValue({} as any);
    vi.spyOn(models.CatalogImportJobModel, "findOne").mockImplementation(() => chainQuery(null) as any);
    vi.spyOn(models.CatalogImportJobModel, "create").mockResolvedValue([] as any);
    vi.spyOn(models.CatalogImportJobModel, "findOneAndUpdate").mockImplementation(() =>
      chainQuery({
        id: "imp_1",
        status: "succeeded",
        summary: { createdProducts: 1, updatedProducts: 0, unchangedProducts: 0, outboxEvents: 1 },
      }) as any,
    );
    vi.spyOn(models.CatalogProductModel, "findOne")
      .mockImplementationOnce(() => chainQuery(null) as any)
      .mockImplementation(() =>
        chainQuery({
          id: "prod_1", vendorCode: "acme", sku: "SKU-1", categoryCode: "cat-b",
          name: "Charger", description: "Fast", priceCents: "1000", version: 1,
          inventory: [{ warehouseCode: "w1", quantity: "5" }], updatedAt: new Date(),
        }) as any,
      );
    vi.spyOn(models.CatalogProductModel, "create").mockResolvedValue([] as any);
    vi.spyOn(models.CatalogProductModel, "find").mockImplementation(() =>
      chainQuery([{ id: "prod_1", version: 1 }]) as any,
    );
    vi.spyOn(models.CatalogProductModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    vi.spyOn(models.CatalogMigrationRunModel, "findOne")
      .mockImplementationOnce(() => chainQuery(null) as any)
      .mockImplementation(() =>
        chainQuery({
          id: "mig_1",
          status: "applied",
          changes: [{ productId: "prod_1", oldCategoryCode: "cat-a", newCategoryCode: "cat-b", expectedVersion: 1, appliedVersion: 2 }],
        }) as any,
      );
    vi.spyOn(models.CatalogMigrationRunModel, "create").mockResolvedValue([] as any);
    vi.spyOn(models.CatalogMigrationRunModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    vi.spyOn(models.CatalogOutboxEventModel, "create").mockResolvedValue([] as any);
    vi.spyOn(models.CatalogOutboxEventModel, "aggregate").mockResolvedValue([{ _id: "pending", count: 2 }] as any);
    vi.spyOn(models.CatalogOutboxEventModel, "updateMany").mockResolvedValue({ modifiedCount: 0 } as any);
    vi.spyOn(models.CatalogOutboxEventModel, "findOneAndUpdate")
      .mockImplementationOnce(() =>
        chainQuery({ id: "ev1", aggregateId: "prod_1", aggregateVersion: 1, eventType: "catalog.product.changed", payload: {}, projection: { attempts: 1 }, broker: { id: "dlv1", attempts: 1 }, createdAt: new Date() }) as any,
      )
      .mockImplementationOnce(() => chainQuery(null) as any)
      .mockImplementationOnce(() =>
        chainQuery({ id: "ev2", aggregateId: "prod_1", aggregateVersion: 1, eventType: "catalog.product.changed", payload: {}, projection: { attempts: 1 }, broker: { id: "dlv2", attempts: 1 }, createdAt: new Date() }) as any,
      )
      .mockImplementation(() => chainQuery(null) as any);
    vi.spyOn(models.CatalogOutboxEventModel, "findOne").mockImplementation(() =>
      chainQuery({ projection: { status: "processing", attempts: 2 }, broker: { status: "processing", attempts: 1 } }) as any,
    );
    vi.spyOn(models.CatalogOutboxEventModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);

    const adapter = new CatalogMongooseAdapter();
    const imp = await adapter.importCatalog({
      vendorCode: "acme",
      vendorDisplayName: "Acme",
      idempotencyKey: "k1",
      sourceSha256: "abc",
      items: [{
        sku: "SKU-1",
        name: "Charger",
        description: "Fast",
        category: { code: "cat-a", displayName: "Cat A" },
        priceCents: 1000n,
        inventory: [{ warehouseCode: "w1", warehouseName: "W1", quantity: 5n }],
      }],
    });
    expect(imp.createdProducts).toBe(1);

    const mig = await adapter.reclassifyCategory({
      actorId: "op1", idempotencyKey: "m1", fromCategoryCode: "cat-a", toCategoryCode: "cat-b", productIds: ["prod_1"],
    });
    expect(mig.changedProducts).toBe(1);

    const rb = await adapter.rollbackMigration("mig_1", "op1");
    expect(rb.status).toBe("rolled_back");

    expect((await adapter.getProduct("prod_1"))?.sku).toBe("SKU-1");
    expect((await adapter.getOutboxStats()).pending).toBe(2);
    expect((await adapter.getBrokerOutboxStats()).pending).toBe(2);
    expect((await adapter.claimProjectionEvents({ workerId: "w1", limit: 2, claimTtlMs: 30000 })).length).toBe(1);
    await adapter.markProjectionDispatched("ev1");
    await adapter.markProjectionFailed("ev1", "boom", 2000);
    expect((await adapter.claimBrokerEvents({ workerId: "w1", limit: 2, claimTtlMs: 30000 })).length).toBe(1);
    await adapter.markBrokerDispatched("dlv2");
    await adapter.markBrokerFailed("dlv2", "boom", 2000);
  });

  it("covers formatError, json helpers, and reviewSolarsarjPricing parsing", async () => {
    const axiosMod = await import("axios");
    const { formatError } = await import("../src/utils/errors.js");
    const { parseJson, stringifyJson } = await import("../src/utils/json.js");
    const { reviewSolarsarjPricing } = await import("../src/services/cpoPricing/solarsarj.js");

    const axErr: any = Object.assign(new Error("Upstream timeout"), {
      isAxiosError: true,
      config: { method: "post", url: "https://example.com/api" },
      response: { status: 502, statusText: "Bad Gateway" },
    });
    expect(formatError(axErr)).toContain("POST https://example.com/api -> 502 Bad Gateway");
    const secretAxErr: any = Object.assign(new Error("Request failed hf_secret1234567890"), {
      isAxiosError: true,
      config: { method: "get", url: "https://example.com/api" },
      response: { status: 401, statusText: "Unauthorized" },
    });
    expect(formatError(secretAxErr)).toBe("[REDACTED]");
    expect(formatError(new Error("boom"))).toBe("boom");
    expect(formatError("raw_str")).toBe("raw_str");

    expect(parseJson(undefined, { ok: false })).toEqual({ ok: false });
    expect(parseJson("{bad", { ok: false })).toEqual({ ok: false });
    expect(parseJson('{"a":1}', {})).toEqual({ a: 1 });
    expect(stringifyJson(undefined)).toBe("null");

    const html = `
      <p>AC-22 22 kW DC CCS-180 60-180 kW</p>
      <p>Misafir kullanicilardan <strong>250 TL</strong> provizyon. 15 dakika sonra dakika basi <strong>5,50</strong> TL</p>
      <table><tr><td>AC-22</td><td>8,50 TL/kWh</td></tr><tr><td>DC CCS-180</td><td>11,90 TL/kWh</td></tr></table>
    `;
    vi.spyOn(axiosMod.default, "get").mockResolvedValueOnce({
      status: 200,
      data: [{
        modified_gmt: "2026-12-12T00:00:00",
        link: "https://solarsarj.org/fiyatlar/",
        title: { rendered: "<b>Fiyatlar</b>" },
        content: { rendered: html },
      }],
    } as any);
    const rev = await reviewSolarsarjPricing();
    expect(rev.cpoKey).toBe("solarsarj");
    expect(rev.policy?.clauses?.guest_pricing).toBeTruthy();

    vi.spyOn(axiosMod.default, "get").mockResolvedValueOnce({ status: 503, data: [] } as any);
    const errRev = await reviewSolarsarjPricing();
    expect(errRev.warnings[0]).toContain("status:503");
  });
});
