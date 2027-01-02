import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const ENV_SNAPSHOT: Record<string, string | undefined> = { ...process.env };
const ACTIVE_MOCKS = new Set<string>();

function registerMock(moduleId: string, factory: () => unknown) {
  ACTIVE_MOCKS.add(moduleId);
  vi.doMock(moduleId, factory);
}

function restoreEnvSnapshot() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ENV_SNAPSHOT)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(ENV_SNAPSHOT)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

describe("routes comprehensive coverage", () => {
  beforeAll(() => {
    restoreEnvSnapshot();
  });

  beforeEach(() => {
    restoreEnvSnapshot();
    vi.resetModules();
    process.env.SKIP_DOTENV_LOAD = "true";
    process.env.NODE_ENV = "test";
  });

  afterEach(() => {
    for (const moduleId of ACTIVE_MOCKS) {
      vi.doUnmock(moduleId);
    }
    ACTIVE_MOCKS.clear();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    restoreEnvSnapshot();
  });

  afterAll(() => {
    for (const moduleId of ACTIVE_MOCKS) {
      vi.doUnmock(moduleId);
    }
    ACTIVE_MOCKS.clear();
    vi.resetModules();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    restoreEnvSnapshot();
  });

  describe("health routes", () => {
    it("evaluates isExternalHealthProbeRequested across truthy and falsy values", async () => {
      const { isExternalHealthProbeRequested } = await import("../src/routes/health.js");
      expect(isExternalHealthProbeRequested("1")).toBe(true);
      expect(isExternalHealthProbeRequested("true")).toBe(true);
      expect(isExternalHealthProbeRequested("YES")).toBe(true);
      expect(isExternalHealthProbeRequested(" On ")).toBe(true);
      expect(isExternalHealthProbeRequested("false")).toBe(false);
      expect(isExternalHealthProbeRequested(undefined)).toBe(false);
    });

    it("handles /health and /ready liveness, caching, in-flight sharing, outbox, and timeout", async () => {
      const { createLivenessHealthRouter } = await import("../src/routes/health.js");

      let resolvePing!: (val: { writablePrimary: boolean }) => void;
      const pingDatabase = vi.fn(
        () =>
          new Promise<{ writablePrimary: boolean }>((resolve) => {
            resolvePing = resolve;
          }),
      );
      const checkOutbox = vi.fn(async () => true);

      const app = express();
      app.use(
        createLivenessHealthRouter({
          pingDatabase,
          checkOutbox,
          outboxRequired: true,
          timeoutMs: 250,
          cacheTtlMs: 500,
        }),
      );

      const healthRes = await request(app).get("/health");
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers["cache-control"]).toBe("no-store");
      expect(healthRes.body).toEqual({ status: "ok" });

      const p1 = request(app).get("/ready").then((r) => r);
      const p2 = request(app).get("/ready").then((r) => r);
      await vi.waitFor(() => expect(pingDatabase).toHaveBeenCalledTimes(1));
      resolvePing({ writablePrimary: true });

      const [ready1, ready2] = await Promise.all([p1, p2]);
      expect(ready1.status).toBe(200);
      expect(ready1.body).toEqual({ status: "ready" });
      expect(ready2.status).toBe(200);

      // Cached result should avoid another probe call within cacheTtlMs
      const cachedRes = await request(app).get("/ready");
      expect(cachedRes.status).toBe(200);
      expect(pingDatabase).toHaveBeenCalledTimes(1);

      // Unready database / outbox / timeout paths (cache disabled)
      const failApp = express();
      failApp.use(
        createLivenessHealthRouter({
          pingDatabase: async () => ({ writablePrimary: false }),
          checkOutbox: async () => true,
          outboxRequired: true,
          cacheTtlMs: 0,
        }),
      );
      const notPrimary = await request(failApp).get("/ready");
      expect(notPrimary.status).toBe(503);
      expect(notPrimary.body).toEqual({ status: "unavailable" });

      const outboxFailApp = express();
      outboxFailApp.use(
        createLivenessHealthRouter({
          pingDatabase: async () => ({ writablePrimary: true }),
          checkOutbox: async () => false,
          outboxRequired: true,
          cacheTtlMs: 0,
        }),
      );
      const outboxFail = await request(outboxFailApp).get("/ready");
      expect(outboxFail.status).toBe(503);

      const timeoutApp = express();
      timeoutApp.use(
        createLivenessHealthRouter({
          pingDatabase: () => new Promise(() => {}),
          outboxRequired: false,
          timeoutMs: 100,
          cacheTtlMs: 0,
        }),
      );
      const timedOut = await request(timeoutApp).get("/ready");
      expect(timedOut.status).toBe(503);
      expect(timedOut.body).toEqual({ status: "unavailable" });
    });

    it("returns full /health/verbose report with healthy, warning, failure, and probe branches", async () => {
      process.env.EVENT_OUTBOX_ENABLED = "true";
      process.env.EVENT_OUTBOX_DISPATCHER_ENABLED = "true";
      process.env.LLM_PROVIDER = "huggingface";
      process.env.OPENAI_API_KEY = "dummy-openai-placeholder";
      process.env.TWITTER_USER_ACCESS_TOKEN = "dummy-x-user-token";
      process.env.SERPER_API_KEY = "dummy-serper-placeholder";

      const pingDatabase = vi.fn(async () => ({ topology: "replicaSet", writablePrimary: true }));
      const getRuntimeSecretsReadiness = vi.fn(async () => ({
        persistedSecretCount: 2,
        masterKeyConfigured: true,
      }));
      const getOutboxStatus = vi.fn(() => ({
        started: true,
        connected: true,
        brokerProvider: "kafka",
      }));
      const schedulerStatus = vi.fn(() => ({
        running: true,
        timezone: "UTC",
        jobs: [{ name: "daily" }],
      }));
      const latestNewsletterDoc = vi.fn(async () => ({
        pipeline_run_id: "run-1",
        newsletter: {
          news_collections: [
            {
              language_variants: [
                { language: "en", post_status: "draft" },
                {
                  language: "tr",
                  post_status: "draft",
                  citation_validation: {
                    valid: true,
                    linked_ratio: 1,
                    missing_citations: [],
                    orphan_citations: [],
                  },
                },
              ],
            },
          ],
        },
      }));
      const runExternalHealthProbes = vi.fn(async () => [
        { id: "external.llm", category: "integration", status: "ok" as const, message: "ok" },
      ]);
      const externalProbeSkippedChecks = vi.fn(() => [
        { id: "external.llm", category: "integration", status: "skip" as const, message: "skipped" },
      ]);

      registerMock("../src/infrastructure/mongodb/connection.js", () => ({ pingDatabase }));
      registerMock("../src/services/runtimeAdmin.js", () => ({ getRuntimeSecretsReadiness }));
      registerMock("../src/services/eventing/outbox.js", () => ({
        getEventOutboxDispatcher: () => ({ getStatus: getOutboxStatus, checkReadiness: async () => true }),
      }));
      registerMock("../src/services/scheduler.js", () => ({ schedulerStatus }));
      registerMock("../src/services/newsletter/index.js", () => ({
        newsletterService: () => ({ latestDocument: latestNewsletterDoc }),
      }));
      registerMock("../src/services/health/externalProbes.js", () => ({
        ExternalHealthProbeCoordinator: class {
          private cached: unknown = null;
          async run(fn: () => Promise<unknown>) {
            if (this.cached) return { source: "cache", value: this.cached };
            const value = await fn();
            this.cached = value;
            return { source: "fresh", value };
          }
        },
        externalProbeErrorCode: (err: unknown) => (err instanceof Error ? err.message : "unknown"),
        externalProbeSkippedChecks,
        runExternalHealthProbes,
      }));

      let scrapeLogs: Array<Record<string, unknown>> = [
        { sourceId: "s1", level: "info", message: "Source ingested 3 records" },
      ];
      let trLogs: Array<Record<string, unknown>> = [];

      registerMock("../src/infrastructure/mongodb/models.js", () => ({
        SourceModel: {
          countDocuments: vi.fn(async () => 2),
          find: vi.fn((filter: Record<string, unknown>) => {
            if (filter.sourceType === "scrape") {
              return {
                sort: () => ({
                  select: () => ({
                    lean: async () => [{ _id: "s1", name: "InsideEVs" }],
                  }),
                }),
              };
            }
            return {
              sort: () => ({
                select: () => ({
                  lean: async () => [
                    { sourceType: "rss", enabled: true },
                    { sourceType: "scrape", enabled: false },
                  ],
                }),
              }),
            };
          }),
        },
        ArticleModel: { countDocuments: vi.fn(async () => 10) },
        PipelineRunModel: {
          countDocuments: vi.fn(async () => 4),
          findOne: vi.fn(() => ({
            sort: () => ({
              lean: async () => ({ status: "success", startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:01:00Z" }),
            }),
          })),
        },
        NewsletterDocumentModel: {
          countDocuments: vi.fn(async () => 1),
          findOne: vi.fn(() => ({
            sort: () => ({
              lean: async () => ({ updatedAt: new Date("2026-01-01T00:00:00Z") }),
            }),
          })),
        },
        PipelineLogModel: {
          find: vi.fn((filter: Record<string, unknown>) => ({
            sort: () => ({
              limit: () => ({
                lean: async () => (filter.step === "turkish_news" ? trLogs : scrapeLogs),
              }),
            }),
          })),
        },
      }));

      const { createOperationalHealthRouter } = await import("../src/routes/health.js");
      const app = express();
      app.use(createOperationalHealthRouter());

      // 1) probe=false -> all checks ok/skip -> overall status ok
      const okRes = await request(app).get("/health/verbose");
      expect(okRes.status).toBe(200);
      expect(okRes.body.status).toBe("ok");
      expect(okRes.body.probeEnabled).toBe(false);
      expect(okRes.body.externalProbeSource).toBe("disabled");
      expect(externalProbeSkippedChecks).toHaveBeenCalledTimes(1);

      // 2) probe=true -> fresh then cached
      const freshRes = await request(app).get("/health/verbose?probe=true&timeoutMs=2500");
      expect(freshRes.status).toBe(200);
      expect(freshRes.body.probeEnabled).toBe(true);
      expect(freshRes.body.externalProbeSource).toBe("fresh");
      expect(freshRes.body.timeoutMs).toBe(2500);

      const cachedRes = await request(app).get("/health/verbose?probe=1");
      expect(cachedRes.body.externalProbeSource).toBe("cache");

      // 3) Failure / warning branches (db fail, unreadable secrets, blocked scraper, invalid tr trace)
      pingDatabase.mockRejectedValueOnce(new Error("db_down"));
      getRuntimeSecretsReadiness.mockResolvedValueOnce({ persistedSecretCount: 3, masterKeyConfigured: false });
      scrapeLogs = [{ sourceId: "s1", level: "error", message: "source_blocked: 403" }];
      trLogs = [{ level: "warning", message: "minor" }];
      latestNewsletterDoc.mockResolvedValueOnce({
        pipeline_run_id: "run-2",
        newsletter: {
          news_collections: [
            {
              language_variants: [
                { language: "en", post_status: "draft" },
                {
                  language: "tr",
                  post_status: "draft",
                  citation_validation: { valid: false, linked_ratio: 0.5, missing_citations: ["1"], orphan_citations: ["9"] },
                },
              ],
            },
          ],
        },
      });

      const failRes = await request(app).get("/health/verbose");
      expect(failRes.status).toBe(200);
      expect(failRes.body.status).toBe("fail");
      const byId = Object.fromEntries(failRes.body.checks.map((c: any) => [c.id, c]));
      expect(byId["database.mongodb"].status).toBe("fail");
      expect(byId["security.runtime_secrets"].status).toBe("fail");
      expect(byId["sanity.scraper"].status).toBe("fail");
      expect(byId["sanity.news_converter"].status).toBe("fail");
    });

    it("handles production outbox disabled, external probe error, and missing newsletter document", async () => {
      process.env.NODE_ENV = "production";
      process.env.EVENT_OUTBOX_ENABLED = "false";
      process.env.EVENT_OUTBOX_DISPATCHER_ENABLED = "false";
      process.env.LLM_PROVIDER = "huggingface";
      delete process.env.OPENAI_API_KEY;
      delete process.env.TWITTER_USER_ACCESS_TOKEN;
      delete process.env.TWITTER_API_KEY;
      delete process.env.SERPER_API_KEY;

      registerMock("../src/infrastructure/mongodb/connection.js", () => ({
        pingDatabase: vi.fn(async () => ({ topology: "single", writablePrimary: true })),
      }));
      registerMock("../src/services/runtimeAdmin.js", () => ({
        getRuntimeSecretsReadiness: vi.fn(async () => ({ persistedSecretCount: 0, masterKeyConfigured: false })),
      }));
      registerMock("../src/services/eventing/outbox.js", () => ({
        getEventOutboxDispatcher: () => ({
          getStatus: () => ({ started: false, connected: false, brokerProvider: "kafka" }),
        }),
      }));
      registerMock("../src/services/scheduler.js", () => ({
        schedulerStatus: () => ({ running: false, timezone: "UTC", jobs: [] }),
      }));
      registerMock("../src/services/newsletter/index.js", () => ({
        newsletterService: () => ({ latestDocument: vi.fn(async () => null) }),
      }));
      registerMock("../src/services/health/externalProbes.js", () => ({
        ExternalHealthProbeCoordinator: class {
          async run() {
            throw new Error("external_probe_rate_limited");
          }
        },
        externalProbeErrorCode: (err: unknown) => (err instanceof Error ? err.message : "err"),
        externalProbeSkippedChecks: () => [],
        runExternalHealthProbes: vi.fn(async () => []),
      }));
      registerMock("../src/infrastructure/mongodb/models.js", () => ({
        SourceModel: {
          countDocuments: vi.fn(async () => 0),
          find: vi.fn(() => ({
            sort: () => ({
              select: () => ({ lean: async () => [] }),
            }),
          })),
        },
        ArticleModel: { countDocuments: vi.fn(async () => 0) },
        PipelineRunModel: {
          countDocuments: vi.fn(async () => 0),
          findOne: vi.fn(() => ({ sort: () => ({ lean: async () => null }) })),
        },
        NewsletterDocumentModel: {
          countDocuments: vi.fn(async () => 0),
          findOne: vi.fn(() => ({ sort: () => ({ lean: async () => null }) })),
        },
        PipelineLogModel: {
          find: vi.fn(() => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) })),
        },
      }));

      const { createOperationalHealthRouter } = await import("../src/routes/health.js");
      const app = express();
      app.use(createOperationalHealthRouter());

      const res = await request(app).get("/health/verbose?probe=true");
      expect(res.status).toBe(200);
      expect(res.body.externalProbeSource).toBe("rate_limited");
      const byId = Object.fromEntries(res.body.checks.map((c: any) => [c.id, c]));
      expect(byId["eventing.outbox_dispatcher"].status).toBe("fail");
      expect(byId["scheduler.cron"].status).toBe("warn");
      expect(byId["sanity.scraper"].status).toBe("skip");
      expect(byId["sanity.news_converter"].status).toBe("warn");
      expect(byId["external.probe_suite"].status).toBe("warn");
      expect(byId["llm.fallback.hf_to_openai"].status).toBe("warn");
      expect(byId["integration.x.post"].status).toBe("warn");
      expect(byId["integration.serper"].status).toBe("warn");
    });
  });

  describe("sources routes", () => {
    function buildSourcesMockDeps(overrides: {
      authorizeErr?: Error;
      sources?: any[];
      existsResult?: unknown;
      foundSource?: any;
      updatedSource?: any;
      healthLogs?: any[];
    } = {}) {
      const sourceDocs = overrides.sources ?? [
        {
          _id: "64b000000000000000000001",
          name: "Electrek",
          sourceType: "rss",
          enabled: true,
          priority: 10,
          pollingMinutes: 60,
          tags: ["ev"],
          config: { url: "https://electrek.example/feed" },
          auth: { bearer: "hidden" },
        },
        {
          _id: "64b000000000000000000002",
          name: "EVX",
          sourceType: "x",
          enabled: true,
          priority: 20,
          pollingMinutes: 30,
          config: { handle: "@ev_handle", limit: 5 },
          auth: null,
        },
      ];

      registerMock("../src/services/platformAdmin/index.js", () => ({
        platformAdminService: () => ({
          authorizeSecretAdminAccess: vi.fn(async () => {
            if (overrides.authorizeErr) throw overrides.authorizeErr;
          }),
        }),
      }));

      const createMock = vi.fn(async (doc: any) => ({
        toObject: () => ({ _id: "64b000000000000000000099", ...doc }),
      }));
      const deleteOneMock = vi.fn(async () => ({ deletedCount: 1 }));
      const findOneAndUpdateMock = vi.fn(() => ({
        lean: async () =>
          overrides.updatedSource !== undefined
            ? overrides.updatedSource
            : { ...sourceDocs[0], enabled: false },
      }));

      registerMock("../src/infrastructure/mongodb/models.js", () => ({
        SourceModel: {
          find: vi.fn((filter: Record<string, unknown> = {}) => {
            const matched = sourceDocs.filter((doc) => {
              if (filter.sourceType && doc.sourceType !== filter.sourceType) return false;
              if (filter.enabled !== undefined && doc.enabled !== filter.enabled) return false;
              return true;
            });
            return {
              sort: () => ({
                lean: async () => matched,
                skip: () => ({
                  limit: () => ({
                    lean: async () => matched.slice(0, 1),
                  }),
                }),
              }),
            };
          }),
          countDocuments: vi.fn(async (filter: Record<string, unknown> = {}) =>
            sourceDocs.filter((doc) => (!filter.sourceType || doc.sourceType === filter.sourceType)).length,
          ),
          findById: vi.fn(() => ({
            lean: async () => (overrides.foundSource !== undefined ? overrides.foundSource : sourceDocs[0]),
          })),
          exists: vi.fn(async () => overrides.existsResult ?? null),
          create: createMock,
          findOneAndUpdate: findOneAndUpdateMock,
          deleteOne: deleteOneMock,
        },
        PipelineLogModel: {
          aggregate: vi.fn(async () =>
            overrides.healthLogs ?? [
              {
                _id: "64b000000000000000000001",
                logs: [
                  {
                    runId: "r1",
                    ts: new Date("2026-01-01T00:00:00Z"),
                    level: "info",
                    message: "Source ingested 2 items",
                    payload: { ingested: 2 },
                  },
                ],
              },
            ],
          ),
        },
      }));

      const fetchRss = vi.fn(async () => ({
        records: [
          {
            externalId: "ext-1",
            title: "800V solid state battery breakthrough in EV platform",
            url: "https://example.test/news/1",
            summary: "800V megawatt charging and battery pack innovation",
            publishedAt: new Date("2026-01-02T00:00:00Z"),
            payload: {},
          },
        ],
        warnings: ["minor"],
        errors: [],
      }));
      const fetchScrape = vi.fn(async () => ({ records: [], warnings: [], errors: [] }));
      const fetchX = vi.fn(async () => ({
        records: [
          {
            externalId: "tw-1",
            title: "New EV battery update",
            url: "https://x.com/ev_handle/status/1",
            summary: "New EV battery update",
            publishedAt: new Date("2026-01-02T12:00:00Z"),
            payload: { id: "1" },
          },
          {
            externalId: "tw-2",
            title: "New EV battery update duplicate",
            url: "https://x.com/ev_handle/status/1",
            summary: "New EV battery update",
            publishedAt: new Date("2026-01-02T11:00:00Z"),
            payload: { id: "2" },
          },
        ],
        warnings: ["rate hint"],
        errors: [],
      }));
      const fetchGrok = vi.fn(async () => ({ records: [], warnings: [], errors: ["grok disabled"] }));

      registerMock("../src/services/connectors/rss.js", () => ({ fetchRss }));
      registerMock("../src/services/connectors/scrape.js", () => ({ fetchScrape }));
      registerMock("../src/services/connectors/x.js", () => ({ fetchX }));
      registerMock("../src/services/connectors/grok.js", () => ({ fetchGrok }));
      registerMock("../src/services/xApiV2.js", () => ({
        buildXApiV2Request: vi.fn((body: any) => ({ endpoint: "https://api.x.com/2/tweets/search/recent", query: body.query })),
      }));

      return { createMock, deleteOneMock, findOneAndUpdateMock, fetchRss, fetchScrape, fetchX, fetchGrok };
    }

    it("covers GET /sources, /sources/page, /sources/health, /taxonomy/packs, and /x/preview", async () => {
      buildSourcesMockDeps();
      const { createSourcesRouter } = await import("../src/routes/sources.js");
      const app = express();
      app.use(express.json());
      app.use(createSourcesRouter());

      const allRes = await request(app).get("/sources");
      expect(allRes.status).toBe(200);
      expect(allRes.body).toHaveLength(2);
      expect(allRes.body[0].id).toBe("64b000000000000000000001");
      expect(allRes.body[0].auth).toBeNull();
      expect(allRes.body[0].authConfigured).toBe(true);
      expect(allRes.body[1].authConfigured).toBe(false);

      const listRes = await request(app).get("/sources?sourceType=rss");
      expect(listRes.status).toBe(200);
      expect(listRes.body).toHaveLength(1);
      expect(listRes.body[0].id).toBe("64b000000000000000000001");

      const pageRes = await request(app).get("/sources/page?limit=1&offset=0&sortBy=id&sortDir=asc&sourceType=rss");
      expect(pageRes.status).toBe(200);
      expect(pageRes.body.items).toHaveLength(1);
      expect(pageRes.body.total).toBe(1);
      expect(pageRes.body.hasMore).toBe(false);
      expect(pageRes.body.sortBy).toBe("id");
      expect(pageRes.body.sortDir).toBe("asc");

      const healthRes = await request(app).get("/sources/health?window=10&sinceHours=48&includeDisabled=true&sourceIds=64b000000000000000000001,invalid-id");
      expect(healthRes.status).toBe(200);
      expect(healthRes.body[0].sourceId).toBe("64b000000000000000000001");

      const packsRes = await request(app).get("/taxonomy/packs");
      expect(packsRes.status).toBe(200);
      expect(Array.isArray(packsRes.body.groups)).toBe(true);

      const xPreviewRes = await request(app).get("/x/preview?limit=10&perUser=10");
      expect(xPreviewRes.status).toBe(200);
      expect(xPreviewRes.body.fetchedCount).toBe(2);
      expect(xPreviewRes.body.warnings).toEqual(["EVX: rate hint"]);
      expect(xPreviewRes.body.dedup.clusters.length).toBeGreaterThanOrEqual(1);
    });

    it("covers /sources/test-scrape across connectors, validation errors, and secret rejection", async () => {
      const { fetchRss, fetchScrape, fetchX, fetchGrok } = buildSourcesMockDeps();
      const { createSourcesRouter } = await import("../src/routes/sources.js");
      const app = express();
      app.use(express.json());
      app.use(createSourcesRouter());

      const badType = await request(app).post("/sources/test-scrape").send({ sourceType: "ftp" });
      expect(badType.status).toBe(400);
      expect(badType.body.detail).toContain("Unsupported sourceType");

      const secretLeak = await request(app)
        .post("/sources/test-scrape")
        .send({ sourceType: "rss", config: { apiKey: "not-allowed" } });
      expect(secretLeak.status).toBe(400);
      expect(secretLeak.body.detail).toContain("appears to contain secrets");

      const rssPreview = await request(app)
        .post("/sources/test-scrape")
        .send({ sourceId: "64b000000000000000000001", sourceType: "rss", limit: 5 });
      expect(rssPreview.status).toBe(200);
      expect(fetchRss).toHaveBeenCalledTimes(1);
      expect(rssPreview.body.fetchedCount).toBe(1);
      expect(rssPreview.body.items).toHaveLength(1);

      await request(app).post("/sources/test-scrape").send({ sourceType: "scrape", config: { url: "https://example.test" } });
      expect(fetchScrape).toHaveBeenCalledTimes(1);

      await request(app).post("/sources/test-scrape").send({ sourceType: "x", config: { handle: "ev" } });
      expect(fetchX).toHaveBeenCalledTimes(1);

      const grokPreview = await request(app).post("/sources/test-scrape").send({ sourceType: "grok" });
      expect(fetchGrok).toHaveBeenCalledTimes(1);
      expect(grokPreview.body.errors).toEqual(["grok disabled"]);
    });

    it("covers POST /x/api-request, POST /sources, PUT /sources/:id, toggle, delete, and 404/409/400 paths", async () => {
      const { createMock, deleteOneMock } = buildSourcesMockDeps({ existsResult: null });
      const { createSourcesRouter } = await import("../src/routes/sources.js");
      const app = express();
      app.use(express.json());
      app.use(createSourcesRouter());

      const xReq = await request(app).post("/x/api-request").send({ query: "ev" });
      expect(xReq.status).toBe(200);
      expect(xReq.body.query).toBe("ev");

      const createRes = await request(app)
        .post("/sources")
        .send({ name: "NewSource", sourceType: "rss", config: { url: "https://example.test/rss" }, priority: 5 });
      expect(createRes.status).toBe(200);
      expect(createMock).toHaveBeenCalledTimes(1);
      expect(createRes.body.id).toBe("64b000000000000000000099");

      const secretAuthRes = await request(app)
        .post("/sources")
        .send({ name: "BadSource", sourceType: "rss", auth: { accessToken: "val" } });
      expect(secretAuthRes.status).toBe(400);

      const updateRes = await request(app)
        .put("/sources/64b000000000000000000001")
        .send({ enabled: false, priority: "invalid-num" });
      expect(updateRes.status).toBe(200);
      expect(updateRes.body.enabled).toBe(false);

      const badIdUpdate = await request(app).put("/sources/not-an-object-id").send({ enabled: true });
      expect(badIdUpdate.status).toBe(404);

      const toggleBadId = await request(app).post("/sources/not-an-object-id/toggle?enabled=true");
      expect(toggleBadId.status).toBe(404);

      const toggleOk = await request(app).post("/sources/64b000000000000000000001/toggle?enabled=yes");
      expect(toggleOk.status).toBe(200);

      const deleteBadId = await request(app).delete("/sources/not-an-object-id");
      expect(deleteBadId.status).toBe(404);

      const deleteOk = await request(app).delete("/sources/64b000000000000000000001");
      expect(deleteOk.status).toBe(200);
      expect(deleteOk.body).toEqual({ deleted: true, sourceId: "64b000000000000000000001" });
      expect(deleteOneMock).toHaveBeenCalledTimes(1);

      // Duplicate name conflict
      vi.resetModules();
      buildSourcesMockDeps({ existsResult: { _id: "existing" } });
      const { createSourcesRouter: createConflictRouter } = await import("../src/routes/sources.js");
      const conflictApp = express();
      conflictApp.use(express.json());
      conflictApp.use(createConflictRouter());

      const conflictRes = await request(conflictApp)
        .post("/sources")
        .send({ name: "Electrek", sourceType: "rss" });
      expect(conflictRes.status).toBe(409);
    });
  });

  describe("pipeline routes", () => {
    function makePipelineMocks(overrides: {
      preflight?: any;
      run?: any;
      dailyPost?: any;
      newsletterDoc?: any;
    } = {}) {
      const preflightResult = overrides.preflight ?? { ready: true, checks: [] };
      const inspectPreflight = vi.fn(async () => preflightResult);
      const preview = vi.fn(async (_op: any, input: any) => ({ ready: true, ...input }));
      const prepareMutation = vi.fn(async (_op: any, input: any) => ({ confirmation: "confirm-1", input }));
      const accept = vi.fn(async () => ({ commandId: "cmd-1", runId: "run-1", status: "accepted" }));
      const status = vi.fn(async (_op: any, id: string) => ({ commandId: id, status: "running" }));

      const runRow = overrides.run !== undefined
        ? overrides.run
        : {
            _id: "run-1",
            status: "success",
            startedAt: new Date("2026-01-01T00:00:00Z"),
            finishedAt: new Date("2026-01-01T00:00:10Z"),
            summary: { generatedPostId: "post-1" },
          };

      registerMock("../src/infrastructure/mongodb/models.js", () => ({
        PipelineRunModel: {
          find: vi.fn(() => ({
            sort: () => ({
              skip: () => ({
                limit: () => ({
                  lean: async () => (runRow ? [runRow] : []),
                }),
              }),
            }),
          })),
          countDocuments: vi.fn(async () => (runRow ? 1 : 0)),
          findById: vi.fn(() => ({ lean: async () => runRow })),
        },
        PipelineLogModel: {
          find: vi.fn(() => ({
            sort: () => ({
              limit: () => ({ lean: async () => [{ step: "ingestion", level: "info", message: "ok" }] }),
              skip: () => ({
                limit: () => ({ lean: async () => [{ step: "ingestion", level: "info", message: "ok" }] }),
              }),
            }),
          })),
          countDocuments: vi.fn(async () => 1),
        },
        AiHarnessRunModel: {
          find: vi.fn(() => ({
            sort: () => ({
              select: () => ({
                limit: () => ({ lean: async () => [] }),
              }),
            }),
          })),
        },
        DailyPostModel: {
          findById: vi.fn(() => ({
            lean: async () =>
              overrides.dailyPost !== undefined
                ? overrides.dailyPost
                : {
                    _id: "post-1",
                    items: [
                      { articleId: "art-2", position: 2 },
                      { articleId: "art-1", position: 1 },
                    ],
                  },
          })),
        },
        ArticleModel: {
          find: vi.fn(() => ({
            lean: async () => [
              { _id: "art-1", title: "First", url: "https://a.test/1", topic: "EV", language: "en" },
              { _id: "art-2", title: "Second", url: "https://a.test/2", topic: "BATTERY", language: "en" },
            ],
          })),
        },
      }));

      registerMock("../src/services/newsletter/index.js", () => ({
        newsletterService: () => ({
          findDocumentByDailyPostId: vi.fn(async () =>
            overrides.newsletterDoc !== undefined
              ? overrides.newsletterDoc
              : {
                  id: "doc-1",
                  post_date: "2026-01-01",
                  newsletter: { news_collections: [{ collection_id: "col-1" }] },
                },
          ),
        }),
      }));

      return { inspectPreflight, preview, prepareMutation, accept, status };
    }

    it("covers preflight, operation preview/prepare/accept/status/recover, and PipelineOperationError codes", async () => {
      const mocks = makePipelineMocks();
      const { createPipelineRouter } = await import("../src/routes/pipeline.js");
      const { PipelineOperationError } = await import("../src/services/pipelineOperations/index.js");

      const operator = {
        actorId: "owner",
        clientId: "client-1",
        scopes: ["pipeline:execute"],
        tokenId: "tok-1",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };

      const app = express();
      app.use(express.json());
      app.use(
        createPipelineRouter({
          inspectPreflight: mocks.inspectPreflight,
          pipelineOperations: {
            preview: mocks.preview,
            prepareMutation: mocks.prepareMutation,
            accept: mocks.accept,
            status: mocks.status,
          },
          authorizePipelineOperator: async () => operator,
        }),
      );

      const preflightRes = await request(app).get("/pipeline/preflight");
      expect(preflightRes.status).toBe(200);
      expect(preflightRes.body.ready).toBe(true);

      const previewOk = await request(app)
        .post("/pipeline/operations/preview")
        .send({ operation: "trigger", sourceIds: ["s1"] });
      expect(previewOk.status).toBe(200);
      expect(previewOk.body.operation).toBe("trigger");

      const unknownField = await request(app)
        .post("/pipeline/operations/preview")
        .send({ operation: "trigger", extraField: true });
      expect(unknownField.status).toBe(400);
      expect(unknownField.body.code).toBe("pipeline_input_invalid");

      const badArrayBody = await request(app).post("/pipeline/operations/preview").send(["not-an-object"]);
      expect(badArrayBody.status).toBe(400);

      const badOp = await request(app).post("/pipeline/operations/preview").send({ operation: "delete_all" });
      expect(badOp.status).toBe(400);

      const prepareOk = await request(app)
        .post("/pipeline/operations/prepare")
        .send({ operation: "trigger", idempotencyKey: "k1", reason: "manual test" });
      expect(prepareOk.status).toBe(200);
      expect(prepareOk.body.confirmation).toBe("confirm-1");

      const acceptOk = await request(app)
        .post("/pipeline/operations/accept")
        .send({ operation: "trigger", idempotencyKey: "k1", reason: "manual test", confirmation: "confirm-1" });
      expect(acceptOk.status).toBe(202);
      expect(acceptOk.body.generatedPostId).toBeNull();

      const aliasRun = await request(app)
        .post("/pipeline/run")
        .send({ idempotencyKey: "k2", reason: "alias", confirmation: "c2" });
      expect(aliasRun.status).toBe(202);

      const aliasAsync = await request(app)
        .post("/pipeline/run/async")
        .send({ idempotencyKey: "k3", reason: "async", confirmation: "c3" });
      expect(aliasAsync.status).toBe(202);

      const recoverRes = await request(app)
        .post("/pipeline/runs/run-0/recover")
        .send({ idempotencyKey: "k4", reason: "retry", confirmation: "c4" });
      expect(recoverRes.status).toBe(202);
      expect(mocks.accept).toHaveBeenLastCalledWith(
        operator,
        expect.objectContaining({ operation: "retry_failed_sources", originalRunId: "run-0" }),
        "c4",
      );

      const statusRes = await request(app).get("/pipeline/operations/cmd-1/status");
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.commandId).toBe("cmd-1");

      // Error status mappings
      mocks.status.mockRejectedValueOnce(new PipelineOperationError("pipeline_command_not_found", "Missing"));
      expect((await request(app).get("/pipeline/operations/cmd-x/status")).status).toBe(404);

      mocks.preview.mockRejectedValueOnce(new PipelineOperationError("pipeline_scope_required", "No scope"));
      expect((await request(app).post("/pipeline/operations/preview").send({ operation: "trigger" })).status).toBe(403);

      mocks.preview.mockRejectedValueOnce(new PipelineOperationError("pipeline_rate_limited", "Slow down"));
      expect((await request(app).post("/pipeline/operations/preview").send({ operation: "trigger" })).status).toBe(429);

      mocks.preview.mockRejectedValueOnce(new PipelineOperationError("pipeline_conflict", "Already active"));
      expect((await request(app).post("/pipeline/operations/preview").send({ operation: "trigger" })).status).toBe(409);

      // Preflight blocked -> 503
      mocks.inspectPreflight.mockResolvedValueOnce({ ready: false, checks: [{ id: "db", status: "fail" }] });
      const blockedPrepare = await request(app)
        .post("/pipeline/operations/prepare")
        .send({ operation: "trigger", idempotencyKey: "k5", reason: "blocked" });
      expect(blockedPrepare.status).toBe(503);
      expect(blockedPrepare.body.code).toBe("pipeline_preflight_blocked");
    });

    it("covers default authorizePipelineOperator OAuth and internalAuth paths", async () => {
      makePipelineMocks();
      const authorizeRequest = vi.fn(async () => ({
        username: "operator-1",
        jti: "jti-1",
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }));
      registerMock("../src/services/internalAuthBoundary.js", () => ({
        internalAuthBoundary: () => ({ authorizeRequest }),
      }));

      const { createPipelineRouter } = await import("../src/routes/pipeline.js");

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        const mode = req.header("x-test-oauth");
        if (mode === "no-scope") {
          (req as any).oauth = { scopes: ["read"], subject: "u1", clientId: "c1", tokenExpiresAt: Math.floor(Date.now() / 1000) + 60, cnfJkt: "jkt" };
        } else if (mode === "expired") {
          (req as any).oauth = { scopes: ["pipeline:operate"], subject: "u1", clientId: "c1", tokenExpiresAt: 1000, cnfJkt: "jkt" };
        } else if (mode === "incomplete") {
          (req as any).oauth = { scopes: ["pipeline:operate"], subject: "", clientId: "c1", tokenExpiresAt: Math.floor(Date.now() / 1000) + 60, cnfJkt: "jkt" };
        } else if (mode === "valid") {
          (req as any).oauth = { scopes: ["pipeline:operate"], subject: "u1", clientId: "c1", tokenExpiresAt: Math.floor(Date.now() / 1000) + 60, cnfJkt: "jkt" };
        }
        next();
      });
      app.use(
        createPipelineRouter({
          inspectPreflight: async () => ({ ready: true } as any),
          pipelineOperations: {
            preview: async (op, input) => ({ operator: op.actorId, ...input } as any),
            prepareMutation: async () => ({} as any),
            accept: async () => ({} as any),
            status: async () => ({} as any),
          },
        }),
      );

      expect((await request(app).post("/pipeline/operations/preview").set("x-test-oauth", "no-scope").send({ operation: "trigger" })).status).toBe(403);
      expect((await request(app).post("/pipeline/operations/preview").set("x-test-oauth", "expired").send({ operation: "trigger" })).status).toBe(401);
      expect((await request(app).post("/pipeline/operations/preview").set("x-test-oauth", "incomplete").send({ operation: "trigger" })).status).toBe(401);

      const oauthOk = await request(app).post("/pipeline/operations/preview").set("x-test-oauth", "valid").send({ operation: "trigger" });
      expect(oauthOk.status).toBe(200);
      expect(oauthOk.body.operator).toBe("u1");

      const internalOk = await request(app).post("/pipeline/operations/preview").send({ operation: "trigger" });
      expect(internalOk.status).toBe(200);
      expect(internalOk.body.operator).toBe("operator-1");
      expect(authorizeRequest).toHaveBeenCalledTimes(1);
    });

    it("covers /pipeline/runs/page, /:runId, /:runId/trace, /:runId/output, and /:runId/logs/page", async () => {
      makePipelineMocks();
      const { createPipelineRouter } = await import("../src/routes/pipeline.js");
      const app = express();
      app.use(express.json());
      app.use(
        createPipelineRouter({
          inspectPreflight: async () => ({ ready: true } as any),
          pipelineOperations: {
            preview: async () => ({} as any),
            prepareMutation: async () => ({} as any),
            accept: async () => ({} as any),
            status: async () => ({} as any),
          },
        }),
      );

      const pageRes = await request(app).get("/pipeline/runs/page?sortBy=finishedAt&sortDir=asc&limit=10&offset=0");
      expect(pageRes.status).toBe(200);
      expect(pageRes.body.items[0].id).toBe("run-1");
      expect(pageRes.body.items[0].durationMs).toBe(10_000);
      expect(pageRes.body.hasMore).toBe(false);

      const getRes = await request(app).get("/pipeline/runs/run-1");
      expect(getRes.status).toBe(200);
      expect(getRes.body.id).toBe("run-1");

      const traceRes = await request(app).get("/pipeline/runs/run-1/trace");
      expect(traceRes.status).toBe(200);
      expect(traceRes.body.run.id).toBe("run-1");

      const outputRes = await request(app).get("/pipeline/runs/run-1/output");
      expect(outputRes.status).toBe(200);
      expect(outputRes.body.selectedArticles.map((a: any) => a.id)).toEqual(["art-1", "art-2"]);
      expect(outputRes.body.newsletter).toEqual({ documentId: "doc-1", collectionId: "col-1" });

      const logsRes = await request(app).get("/pipeline/runs/run-1/logs/page?level=info&sortDir=desc");
      expect(logsRes.status).toBe(200);
      expect(logsRes.body.items).toHaveLength(1);
      expect(logsRes.body.sortDir).toBe("desc");

      // 404 cases when run is null
      vi.resetModules();
      makePipelineMocks({ run: null });
      const { createPipelineRouter: createMissingRouter } = await import("../src/routes/pipeline.js");
      const missingApp = express();
      missingApp.use(
        createMissingRouter({
          inspectPreflight: async () => ({ ready: true } as any),
          pipelineOperations: {
            preview: async () => ({} as any),
            prepareMutation: async () => ({} as any),
            accept: async () => ({} as any),
            status: async () => ({} as any),
          },
        }),
      );
      expect((await request(missingApp).get("/pipeline/runs/nope")).status).toBe(404);
      expect((await request(missingApp).get("/pipeline/runs/nope/trace")).status).toBe(404);
      expect((await request(missingApp).get("/pipeline/runs/nope/output")).status).toBe(404);
    });
  });

  describe("newsletter routes", () => {
    it("covers all newsletter document, HITL approval, X publishing, rollback, and posted-news endpoints", async () => {
      const sampleDocs = [
        {
          id: "doc-1",
          post_date: "2026-01-01",
          pipeline_run_id: "run-100",
          newsletter: {
            news_collections: [
              {
                collection_id: "col-1",
                language_variants: [{ language: "tr" }, { language: "en" }],
              },
            ],
          },
        },
        {
          id: "doc-2",
          post_date: "2026-01-02",
          newsletter: {
            news_collections: [
              {
                collection_id: "col-2",
                language_variants: [{ language: "en" }],
              },
            ],
          },
        },
      ];

      const newsletterStub = {
        latestDocument: vi.fn(async () => sampleDocs[0]),
        listDocuments: vi.fn(async (_status?: string, limit = 20, offset = 0) => ({
          items: sampleDocs.slice(offset, offset + limit),
          total: sampleDocs.length,
        })),
        getDocument: vi.fn(async (id: string) => (id === "doc-1" ? sampleDocs[0] : null)),
        findPublishingContextForArticle: vi.fn(async () => ({ articleId: "art-1", language: "tr" })),
        listVersions: vi.fn(async () => ({ items: [{ versionId: "v1" }], total: 1 })),
        saveDraft: vi.fn(async (args: any) => ({ saved: true, ...args })),
        refineWithChatbot: vi.fn(async (args: any) => ({ refined: true, ...args })),
        approveConvertToTurkish: vi.fn(async (args: any) => {
          await args.onRunCompleted("run-100");
          return { converted: true, documentId: args.documentId };
        }),
        authorize: vi.fn(async (id: string) => (id === "doc-1" ? sampleDocs[0] : { id, pipeline_run_id: "" })),
        approveNewsItem: vi.fn(async (args: any) => ({ approved: args.approved, actor: args.actor })),
        markManualPosted: vi.fn(async (id: string, note?: string) => ({ id, status: "manual_posted", note })),
        markDeleted: vi.fn(async (id: string, note?: string) => ({ id, status: "deleted", note })),
        rollbackToVersion: vi.fn(async (args: any) => ({ rolledBack: true, ...args })),
      };

      const publishingStub = {
        approveAndPublishNews: vi.fn(async (args: any) => ({ published: true, ...args })),
        prepareNewsForApproval: vi.fn(async (args: any) => ({ prepared: true, ...args })),
        listPostedNews: vi.fn(async () => ({ items: [{ id: "pn-1" }], total: 1 })),
      };

      registerMock("../src/services/newsletter/index.js", () => ({
        newsletterService: () => newsletterStub,
      }));
      registerMock("../src/services/newsPublishing/index.js", () => ({
        newsPublishingService: () => publishingStub,
      }));

      const markSourcesFetchedForRun = vi.fn(async () => ({ updated: 1 }));
      const authorizeHitlPublish = vi.fn(async (req: express.Request) => {
        if (!req.header("authorization")) {
          const err = new Error("auth_required") as Error & { statusCode?: number; code?: string };
          err.statusCode = 401;
          err.code = "auth_required";
          throw err;
        }
      });

      const { createNewsletterRouter } = await import("../src/routes/newsletter.js");
      const app = express();
      app.use(express.json());
      app.use(createNewsletterRouter({ markSourcesFetchedForRun, authorizeHitlPublish }));

      expect((await request(app).get("/newsletter/documents/latest")).body.id).toBe("doc-1");

      const pageAll = await request(app).get("/newsletter/documents/page?limit=1&offset=0&sortBy=post_date&sortDir=asc");
      expect(pageAll.status).toBe(200);
      expect(pageAll.body.total).toBe(2);
      expect(pageAll.body.hasMore).toBe(true);

      const pageTr = await request(app).get("/newsletter/documents/page?language=tr");
      expect(pageTr.status).toBe(200);
      expect(pageTr.body.total).toBe(1);
      expect(pageTr.body.items[0].id).toBe("doc-1");

      expect((await request(app).get("/newsletter/documents/doc-1")).status).toBe(200);
      expect((await request(app).get("/newsletter/documents/missing")).status).toBe(404);

      const ctxRes = await request(app).get("/newsletter/news/art-1/x-publishing-context?language=tr");
      expect(ctxRes.status).toBe(200);
      expect(ctxRes.body.context.articleId).toBe("art-1");

      const versionsRes = await request(app).get("/newsletter/documents/doc-1/versions?collectionId=col-1&language=tr&sortDir=asc");
      expect(versionsRes.status).toBe(200);
      expect(versionsRes.body.items).toHaveLength(1);

      const saveRes = await request(app)
        .post("/newsletter/documents/doc-1/save-draft")
        .send({ collectionId: "col-1", language: "tr", headline: "H", contentMarkdown: "M" });
      expect(saveRes.status).toBe(200);
      expect(saveRes.body.saved).toBe(true);

      const refineRes = await request(app)
        .post("/newsletter/documents/doc-1/refine")
        .send({ collectionId: "col-1", sourceLanguage: "en", targetLanguage: "tr", userInstruction: "shorter" });
      expect(refineRes.status).toBe(200);
      expect(refineRes.body.refined).toBe(true);

      const convertRes = await request(app)
        .post("/newsletter/documents/doc-1/approve-convert-tr")
        .send({ collectionId: "col-1", maxArticles: 5 });
      expect(convertRes.status).toBe(200);
      expect(markSourcesFetchedForRun).toHaveBeenCalledWith("run-100", "approve_convert_tr");

      const authRes = await request(app)
        .post("/newsletter/documents/doc-1/authorize")
        .send({ note: "ready", collectionId: "col-1", language: "tr" });
      expect(authRes.status).toBe(200);
      expect(markSourcesFetchedForRun).toHaveBeenCalledWith("run-100", "authorize");

      const authNoRun = await request(app).post("/newsletter/documents/doc-2/authorize").send({});
      expect(authNoRun.status).toBe(200);
      expect(markSourcesFetchedForRun).toHaveBeenCalledTimes(2);

      const bulkPostToX = await request(app).post("/newsletter/documents/doc-1/post-to-x");
      expect(bulkPostToX.status).toBe(409);
      expect(bulkPostToX.body.code).toBe("hitl_draft_required");

      const badApproval = await request(app)
        .post("/newsletter/documents/doc-1/news/art-1/approval")
        .send({ approved: "yes" });
      expect(badApproval.status).toBe(400);

      const okApproval = await request(app)
        .post("/newsletter/documents/doc-1/news/art-1/approval")
        .send({ approved: true, collectionId: "col-1", note: "looks good" });
      expect(okApproval.status).toBe(200);
      expect(okApproval.body.actor).toBe("local-operator");

      const directPostToX = await request(app).post("/newsletter/documents/doc-1/news/art-1/post-to-x");
      expect(directPostToX.status).toBe(409);
      expect(directPostToX.body.code).toBe("hitl_draft_required");

      const unauthPrepare = await request(app)
        .post("/newsletter/documents/doc-1/news/art-1/prepare-x-post")
        .send({ collectionId: "col-1" });
      expect(unauthPrepare.status).toBe(401);

      const okPrepare = await request(app)
        .post("/newsletter/documents/doc-1/news/art-1/prepare-x-post")
        .set("Authorization", "Bearer op-token")
        .send({ collectionId: "col-1" });
      expect(okPrepare.status).toBe(200);
      expect(okPrepare.body.prepared).toBe(true);

      const okPublish = await request(app)
        .post("/newsletter/documents/doc-1/news/art-1/approve-and-post-to-x")
        .set("Authorization", "Bearer op-token")
        .send({ collectionId: "col-1", postedNewsId: "pn-1", confirmation: "confirm" });
      expect(okPublish.status).toBe(200);
      expect(okPublish.body.published).toBe(true);

      const postedPage = await request(app).get("/posted-news/page?documentId=doc-1&limit=10&offset=0");
      expect(postedPage.status).toBe(200);
      expect(postedPage.body.hasMore).toBe(false);

      expect((await request(app).post("/newsletter/documents/doc-1/manual-posted").send({ note: "done" })).body.status).toBe("manual_posted");
      expect((await request(app).post("/newsletter/documents/doc-1/delete").send({ note: "dup" })).body.status).toBe("deleted");
      expect((await request(app).post("/newsletter/documents/doc-1/rollback").send({ versionId: "v1", note: "revert" })).body.rolledBack).toBe(true);
    });
  });

  describe("catalog routes", () => {
    it("covers actor header enforcement, imports, product lookup, reclassify, rollback, and internal auth mode", async () => {
      const catalogStub = {
        getOutboxStats: vi.fn(async () => ({ pending: 0 })),
        getBrokerOutboxStats: vi.fn(async () => ({ delivered: 5 })),
        importCatalog: vi.fn(async (body: any) => ({ reused: Boolean(body.reused), count: 2 })),
        getProduct: vi.fn(async (id: string) => (id === "p-1" ? { id: "p-1", name: "Charger" } : null)),
        reclassifyCategory: vi.fn(async (body: any) => ({ reused: Boolean(body.reused), actorId: body.actorId })),
        rollbackMigration: vi.fn(async (runId: string, actorId: string) => ({ runId, actorId, rolledBack: true })),
      };

      registerMock("../src/services/catalog/index.js", () => ({
        catalogService: () => catalogStub,
      }));

      // Mode 1: CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH = false -> requires x-catalog-actor-id
      process.env.CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH = "false";
      const { createCatalogRouter } = await import("../src/routes/catalog.js");
      const app = express();
      app.use(express.json());
      app.use(createCatalogRouter());

      const missingActor = await request(app).get("/catalog/health");
      expect(missingActor.status).toBe(401);
      expect(missingActor.body.code).toBe("catalog_actor_required");

      const healthRes = await request(app).get("/catalog/health").set("x-catalog-actor-id", "actor-1");
      expect(healthRes.status).toBe(200);
      expect(healthRes.body).toEqual({
        service: "catalog",
        outbox: { pending: 0 },
        brokerOutbox: { delivered: 5 },
      });

      const importCreated = await request(app)
        .post("/catalog/imports")
        .set("x-catalog-actor-id", "actor-1")
        .send({ reused: false });
      expect(importCreated.status).toBe(201);

      const importReused = await request(app)
        .post("/catalog/imports")
        .set("x-catalog-actor-id", "actor-1")
        .send({ reused: true });
      expect(importReused.status).toBe(200);

      expect((await request(app).get("/catalog/products/p-1").set("x-catalog-actor-id", "actor-1")).status).toBe(200);
      const missingProduct = await request(app).get("/catalog/products/missing").set("x-catalog-actor-id", "actor-1");
      expect(missingProduct.status).toBe(404);
      expect(missingProduct.body.code).toBe("catalog_product_not_found");

      const reclassifyCreated = await request(app)
        .post("/catalog/migrations/reclassify")
        .set("x-catalog-actor-id", "actor-1")
        .send({ from: "a", to: "b", reused: false });
      expect(reclassifyCreated.status).toBe(201);
      expect(reclassifyCreated.body.actorId).toBe("actor-1");

      const reclassifyReused = await request(app)
        .post("/catalog/migrations/reclassify")
        .set("x-catalog-actor-id", "actor-1")
        .send({ reused: true });
      expect(reclassifyReused.status).toBe(200);

      const rollbackRes = await request(app)
        .post("/catalog/migrations/mig-1/rollback")
        .set("x-catalog-actor-id", "actor-1");
      expect(rollbackRes.status).toBe(200);
      expect(rollbackRes.body).toEqual({ runId: "mig-1", actorId: "actor-1", rolledBack: true });

      // Mode 2: CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH = true -> uses internalAuthBoundary
      vi.resetModules();
      process.env.CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH = "true";
      registerMock("../src/services/catalog/index.js", () => ({
        catalogService: () => catalogStub,
      }));
      registerMock("../src/services/internalAuthBoundary.js", () => ({
        internalAuthBoundary: () => ({
          authorizeRequest: vi.fn(async () => ({ username: "internal-admin" })),
        }),
      }));

      const { createCatalogRouter: createAuthCatalogRouter } = await import("../src/routes/catalog.js");
      const authApp = express();
      authApp.use(express.json());
      authApp.use(createAuthCatalogRouter());

      const authRollback = await request(authApp).post("/catalog/migrations/mig-2/rollback");
      expect(authRollback.status).toBe(200);
      expect(authRollback.body.actorId).toBe("internal-admin");
    });
  });
});
