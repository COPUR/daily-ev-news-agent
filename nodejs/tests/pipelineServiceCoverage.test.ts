import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RunStatus, RunTrigger } from "../src/domain/persistence.js";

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

describe("pipeline service coverage", () => {
  beforeAll(() => {
    restoreEnvSnapshot();
  });

  beforeEach(() => {
    restoreEnvSnapshot();
    vi.resetModules();
    process.env.SKIP_DOTENV_LOAD = "true";
    process.env.NODE_ENV = "test";
    process.env.EVENT_OUTBOX_ENABLED = "true";
    process.env.EVENT_OUTBOX_STRICT = "false";
    process.env.DAILY_POST_LANGUAGE = "en";
    process.env.VERBOSE_LOGS = "false";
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

  function setupPipelineMocks(options: {
    itemsIngested?: number;
    errorsCount?: number;
    sourceIdsForDue?: string[];
    sources?: any[];
    rawUpsertedCount?: number;
    rawFindOneRow?: any;
    sourceUpdateMatched?: number;
    selectedCount?: number;
    generatedPostId?: string;
    reusedExistingPost?: boolean;
    staleRuns?: any[];
    runById?: any;
    outboxError?: Error;
    createRunError?: Error;
    ingestImpl?: (args: any) => Promise<any>;
  } = {}) {
    const itemsIngested = options.itemsIngested ?? 2;
    const errorsCount = options.errorsCount ?? 0;
    const sourceDocs = options.sources ?? [
      {
        _id: "src-1",
        name: "Electrek",
        sourceType: "rss",
        pollingMinutes: 60,
        lastFetchedAt: null,
        lastAttemptAt: null,
        nextAttemptAt: null,
        consecutiveFailures: 0,
        tags: ["ev"],
        config: { url: "https://example.test/rss" },
      },
    ];

    const pipelineRunCreate = vi.fn(async () => {
      if (options.createRunError) throw options.createRunError;
      return {};
    });
    const pipelineRunUpdateOne = vi.fn(async () => ({ modifiedCount: 1 }));
    const pipelineRunFindById = vi.fn(() => ({
      select: () => ({
        lean: async () => (options.runById !== undefined ? options.runById : null),
      }),
    }));
    const pipelineRunFind = vi.fn(() => ({
      select: () => ({
        lean: async () => options.staleRuns ?? [],
      }),
    }));

    const pipelineLogCreate = vi.fn(async () => ({}));
    const rawItemUpdateOne = vi.fn(async () => ({ upsertedCount: options.rawUpsertedCount ?? 1 }));
    const rawItemFindOne = vi.fn(() => ({
      select: () => ({
        lean: async () => (options.rawFindOneRow !== undefined ? options.rawFindOneRow : { _id: "raw-1" }),
      }),
    }));
    const rawItemFind = vi.fn(() => ({
      sort: () => ({
        lean: async () => [
          {
            _id: "raw-1",
            sourceId: "src-1",
            title: "EV Solid State",
            url: "https://example.test/1",
            normalizedUrl: "https://example.test/1",
            publishedAt: new Date("2026-01-01T00:00:00Z"),
            author: "Reporter",
            summary: "Summary",
            rawPayload: {},
          },
        ],
      }),
    }));
    const rawItemCount = vi.fn(async () => 2);

    const sourceFind = vi.fn(() => ({
      sort: () => ({
        lean: async () => sourceDocs,
      }),
    }));
    const sourceFindById = vi.fn(() => ({
      select: () => ({
        lean: async () => ({ _id: "src-1", tags: ["ev"] }),
      }),
    }));
    const sourceUpdateOne = vi.fn(async () => ({ matchedCount: options.sourceUpdateMatched ?? 1 }));
    const sourceUpdateMany = vi.fn(async () => ({ modifiedCount: 1 }));

    const articleCreate = vi.fn(async () => ({}));
    const articleFind = vi.fn(() => ({
      sort: () => ({
        limit: () => ({
          select: () => ({
            lean: async () => [{ _id: "art-1" }],
          }),
        }),
      }),
    }));
    const articleCount = vi.fn(async () => 1);

    registerMock("../src/infrastructure/mongodb/models.js", () => ({
      PipelineRunModel: {
        create: pipelineRunCreate,
        updateOne: pipelineRunUpdateOne,
        findById: pipelineRunFindById,
        find: pipelineRunFind,
      },
      PipelineLogModel: {
        create: pipelineLogCreate,
      },
      RawItemModel: {
        updateOne: rawItemUpdateOne,
        findOne: rawItemFindOne,
        find: rawItemFind,
        countDocuments: rawItemCount,
      },
      SourceModel: {
        find: sourceFind,
        findById: sourceFindById,
        updateOne: sourceUpdateOne,
        updateMany: sourceUpdateMany,
      },
      ArticleModel: {
        create: articleCreate,
        find: articleFind,
        countDocuments: articleCount,
      },
    }));

    const outboxEnqueue = vi.fn(async () => {
      if (options.outboxError) throw options.outboxError;
    });
    registerMock("../src/services/eventing/outbox.js", () => ({
      eventOutboxRepository: { enqueue: outboxEnqueue },
    }));

    const loggerMock = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    registerMock("../src/utils/logger.js", () => ({
      activeTraceContext: () => ({ traceId: "trace-123", spanId: "span-456" }),
      logger: loggerMock,
    }));

    const enrichArticle = vi.fn(async () => undefined);
    registerMock("../src/services/enrichment.js", () => ({ enrichArticle }));
    registerMock("../src/services/scraperAdvisor.js", () => ({
      createConfiguredScrapeAdvisor: vi.fn(() => null),
    }));
    registerMock("../src/services/ingestion/connectors.js", () => ({
      createDefaultIngestionConnectorRegistry: vi.fn(() => ({})),
    }));

    const runIngestionApplication = vi.fn(async (args: any) => {
      if (options.ingestImpl) return options.ingestImpl(args);
      await args.persistence.listEnabledSources();
      if (itemsIngested > 0) {
        await args.persistence.appendRawItem({
          sourceId: "src-1",
          runId: args.runId,
          externalId: "ext-1",
          title: "EV Solid State",
          url: "https://example.test/1",
          normalizedUrl: args.normalizeUrl("https://example.test/1"),
          publishedAt: new Date("2026-01-01T00:00:00Z"),
          author: "Reporter",
          summary: "Summary",
          rawPayload: {
            signal: {
              accepted: true,
              signalScore: 80,
              jargonScore: 10,
              trendPack: "battery",
              is2026Trend: true,
              skipReason: null,
              minSignalScore: 20,
            },
          },
        });
        await args.persistence.updateSourceConfig("src-1", { url: "https://example.test/rss" });
        await args.persistence.recordSourceAttempt("src-1", {
          attemptedAt: new Date("2026-01-01T00:00:00Z"),
          nextAttemptAt: new Date("2026-01-01T01:00:00Z"),
          consecutiveFailures: 0,
          outcome: "success",
          error: null,
        });
      }
      await args.logger.logStep({
        runId: args.runId,
        level: "info",
        step: "ingestion",
        message: "Ingested",
      });
      return {
        itemsIngested,
        errorsCount,
        sourceIdsForDue: options.sourceIdsForDue ?? ["src-1"],
        sources: [
          {
            sourceId: "src-1",
            sourceName: "Electrek",
            fetched: itemsIngested,
            ingested: itemsIngested,
            skipped: false,
          },
        ],
      };
    });
    registerMock("../src/services/ingestion/application.js", () => ({ runIngestionApplication }));

    const runContentNormalizationApplication = vi.fn(async (args: any) => {
      const raws = await args.persistence.listRawItemsByRunId(args.runId);
      const src = await args.persistence.loadSource(raws[0].sourceId);
      await args.persistence.createArticle({
        sourceId: src.id,
        rawItemId: raws[0].id,
        ingestionRunId: args.runId,
        title: raws[0].title,
        url: raws[0].url,
        normalizedUrl: raws[0].normalizedUrl,
        canonicalDomain: args.canonicalDomain(raws[0].url),
        publishedAt: raws[0].publishedAt,
        author: raws[0].author,
        summary: raws[0].summary,
        language: "en",
        tags: src.tags,
        topic: "EV",
        status: "ready",
        signals: {},
        jargonScore: 0,
        trendPack: null,
        is2026Trend: false,
        extractedFacts: {},
      });
      return { created: 1, skipped: 0 };
    });

    const runContentEnrichmentApplication = vi.fn(async (args: any) => {
      const pending = await args.persistence.listArticlesForEnrichment(args.runId, 10);
      await args.enricher.enrichArticle(pending[0].id);
      const remaining = await args.persistence.countArticlesStillMissingEnrichment(args.runId);
      return { enriched: pending.length, remaining };
    });

    const requestDedupRunFromContentApplication = vi.fn(async (args: any) => {
      const dedupRes = await args.runner.runRecent(args.days, { runId: args.runId });
      return {
        duplicatesCount: dedupRes.duplicatesCount,
        dedupRunId: "dedup-1",
        dedupStatus: "completed",
        requestedEventId: "evt-dedup-1",
      };
    });

    registerMock("../src/services/content/application.js", () => ({
      runContentNormalizationApplication,
      runContentEnrichmentApplication,
      requestDedupRunFromContentApplication,
    }));

    const dedupRunRecent = vi.fn(async () => ({ duplicatesCount: 1 }));
    registerMock("../src/services/dedupEngine/index.js", () => ({
      dedupEngineService: { runRecent: dedupRunRecent },
    }));

    const runDailyPublishing = vi.fn(async () => ({
      selectedCount: options.selectedCount !== undefined ? options.selectedCount : 3,
      generatedPostId: options.generatedPostId !== undefined ? options.generatedPostId : "post-1",
      outputLanguage: "en" as const,
      reusedExistingPost: Boolean(options.reusedExistingPost),
      generatedBy: "openai",
      fallbackReason: null,
    }));
    registerMock("../src/services/publishing/index.js", () => ({
      publishingService: () => ({ runDailyPublishing }),
    }));

    registerMock("../src/infrastructure/observability/pipelineRunTracing.js", () => ({
      withPipelineRunTrace: vi.fn((_ctx: unknown, fn: () => Promise<unknown>) => fn()),
    }));

    const observePipelineRun = vi.fn();
    const observePipelineStage = vi.fn();
    registerMock("../src/infrastructure/observability/metrics.js", () => ({
      observePipelineRun,
      observePipelineStage,
    }));

    return {
      pipelineRunCreate,
      pipelineRunUpdateOne,
      pipelineLogCreate,
      rawItemUpdateOne,
      sourceUpdateMany,
      articleCreate,
      outboxEnqueue,
      loggerMock,
      enrichArticle,
      runDailyPublishing,
      observePipelineRun,
      observePipelineStage,
    };
  }

  it("runs full pipeline end-to-end when items are ingested and marks scheduled sources due", async () => {
    process.env.VERBOSE_LOGS = "true";
    const mocks = setupPipelineMocks({ itemsIngested: 2, sourceIdsForDue: ["src-1"] });
    const { runPipeline } = await import("../src/services/pipeline.js");

    const outcome = await runPipeline({
      runId: "run-full-1",
      trigger: RunTrigger.scheduled,
      outputLanguage: "tr",
    });

    expect(outcome).toEqual({
      runId: "run-full-1",
      status: RunStatus.success,
      itemsIngested: 2,
      itemsNormalized: 1,
      duplicatesCount: 1,
      selectedCount: 3,
      errorsCount: 0,
      generatedPostId: "post-1",
    });
    expect(mocks.pipelineRunCreate).toHaveBeenCalledTimes(1);
    expect(mocks.articleCreate).toHaveBeenCalledTimes(1);
    expect(mocks.enrichArticle).toHaveBeenCalledWith("art-1");
    expect(mocks.outboxEnqueue).toHaveBeenCalledTimes(2); // news.raw.ingested + ingestion.completed
    expect(mocks.sourceUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.observePipelineRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: RunStatus.success, editorialResult: "generated" }),
    );
  });

  it("skips content stages when zero items ingested, handles skipPublishing and partial status", async () => {
    const mocks = setupPipelineMocks({
      itemsIngested: 0,
      errorsCount: 1,
      selectedCount: 0,
      generatedPostId: "",
    });
    const { runPipeline } = await import("../src/services/pipeline.js");

    const skippedRes = await runPipeline({
      runId: "run-skip-1",
      skipPublishing: true,
    });
    expect(skippedRes.status).toBe(RunStatus.partial);
    expect(skippedRes.itemsNormalized).toBe(0);
    expect(mocks.runDailyPublishing).not.toHaveBeenCalled();
    expect(mocks.observePipelineStage).toHaveBeenCalledWith({
      stage: "post_generation",
      outcome: "skipped",
      durationMs: 0,
    });

    // When publishing runs but returns 0 selected & no postId -> logs Rank & Draft skipped
    const noStoriesRes = await runPipeline({
      runId: "run-empty-2",
      skipPublishing: false,
    });
    expect(noStoriesRes.status).toBe(RunStatus.partial);
    expect(mocks.runDailyPublishing).toHaveBeenCalledTimes(1);
    expect(mocks.pipelineLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-empty-2",
        step: "post_generation",
        message: "Rank & Draft skipped: no new stories since the last run",
      }),
    );
  });

  it("handles sourceIds mismatch failure, non-strict vs strict outbox errors, and existing raw items", async () => {
    // 1) sourceIds mismatch throws pipeline_sources_unavailable_at_execution
    const mocks1 = setupPipelineMocks({
      sources: [{ _id: "src-1", name: "OnlyOne", sourceType: "rss" }],
    });
    const { runPipeline } = await import("../src/services/pipeline.js");
    const failOutcome = await runPipeline({
      runId: "run-fail-sources",
      trigger: RunTrigger.scheduled,
      sourceIds: ["src-1", "src-missing"],
    });
    expect(failOutcome.status).toBe(RunStatus.failed);
    expect(failOutcome.errorsCount).toBe(1);
    expect(mocks1.sourceUpdateMany).not.toHaveBeenCalled();
    expect(mocks1.pipelineLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        step: "ingestion",
        message: "Pipeline failed during ingestion",
      }),
    );

    // 2) Outbox enqueue error with EVENT_OUTBOX_STRICT=false logs warn and succeeds; rawUpsertedCount=0 skips raw event
    vi.resetModules();
    process.env.EVENT_OUTBOX_ENABLED = "true";
    process.env.EVENT_OUTBOX_STRICT = "false";
    const mocks2 = setupPipelineMocks({
      rawUpsertedCount: 0,
      outboxError: new Error("broker unavailable"),
    });
    const { runPipeline: runPipelineWarn } = await import("../src/services/pipeline.js");
    const warnOutcome = await runPipelineWarn({ runId: "run-outbox-warn" });
    expect(warnOutcome.status).toBe(RunStatus.success);
    expect(mocks2.loggerMock.warn).toHaveBeenCalled();

    // 3) Outbox enqueue error with EVENT_OUTBOX_STRICT=true fails the pipeline
    vi.resetModules();
    process.env.EVENT_OUTBOX_ENABLED = "true";
    process.env.EVENT_OUTBOX_STRICT = "true";
    const mocks3 = setupPipelineMocks({
      rawUpsertedCount: 1,
      outboxError: new Error("strict broker error"),
    });
    const { runPipeline: runPipelineStrict } = await import("../src/services/pipeline.js");
    const strictOutcome = await runPipelineStrict({ runId: "run-outbox-strict" });
    expect(strictOutcome.status).toBe(RunStatus.failed);
    expect(mocks3.loggerMock.error).toHaveBeenCalled();
  });

  it("covers runPipelineWithAcceptance, startPipelineRunAsync, and async failure finalization", async () => {
    setupPipelineMocks();
    const { runPipelineWithAcceptance, startPipelineRunAsync } = await import("../src/services/pipeline.js");

    const acceptedSpy = vi.fn();
    const acceptedOutcome = await runPipelineWithAcceptance({ runId: "run-acc-1" }, acceptedSpy);
    expect(acceptedSpy).toHaveBeenCalledTimes(1);
    expect(acceptedOutcome.status).toBe(RunStatus.success);

    const asyncOutcome = await startPipelineRunAsync({ runId: "run-async-1" });
    expect(asyncOutcome).toEqual({
      runId: "run-async-1",
      status: RunStatus.running,
      itemsIngested: 0,
      itemsNormalized: 0,
      duplicatesCount: 0,
      selectedCount: 0,
      errorsCount: 0,
    });
    // Allow background execution promise to settle cleanly before test ends
    await new Promise((r) => setTimeout(r, 20));

    // Reject before acceptance when PipelineRunModel.create throws
    vi.resetModules();
    setupPipelineMocks({ createRunError: new Error("mongo_insert_failed") });
    const { startPipelineRunAsync: startFailingAsync } = await import("../src/services/pipeline.js");
    await expect(startFailingAsync({ runId: "run-async-create-fail" })).rejects.toThrow("mongo_insert_failed");
  });

  it("covers markSourcesFetchedForRun, recoverActiveRunsOnShutdown, and recoverStalePipelineRuns", async () => {
    // 1) markSourcesFetchedForRun missing run, skipped-only, and active sources
    const mocks = setupPipelineMocks({
      runById: null,
      staleRuns: [],
    });
    const { markSourcesFetchedForRun, recoverActiveRunsOnShutdown, recoverStalePipelineRuns } =
      await import("../src/services/pipeline.js");

    expect(await markSourcesFetchedForRun("missing-run", "test")).toEqual({
      updated: 0,
      sourceIds: [],
      dueAt: null,
    });

    expect(await recoverActiveRunsOnShutdown()).toEqual({ recovered: 0, runIds: [] });
    expect(await recoverStalePipelineRuns({ staleMinutes: 30 })).toEqual({
      recovered: 0,
      staleMinutes: 30,
      runIds: [],
    });

    // With non-skipped sources
    vi.resetModules();
    const mocksWithRun = setupPipelineMocks({
      runById: {
        _id: "run-mark-1",
        summary: {
          sources: [
            { sourceId: "src-1", skipped: false },
            { sourceId: "src-2", skipped: true },
            { sourceId: "src-1", skipped: false },
          ],
        },
      },
      staleRuns: [
        {
          _id: "stale-1",
          startedAt: new Date("2026-01-01T00:00:00Z"),
          errorsCount: 0,
          summary: { existing: true },
        },
      ],
    });
    const {
      markSourcesFetchedForRun: markFetched,
      recoverStalePipelineRuns: recoverStale,
    } = await import("../src/services/pipeline.js");

    const markRes = await markFetched("run-mark-1", "authorize");
    expect(markRes.updated).toBe(1);
    expect(markRes.sourceIds).toEqual(["src-1"]);
    expect(typeof markRes.dueAt).toBe("string");
    expect(mocksWithRun.sourceUpdateMany).toHaveBeenCalledWith(
      { _id: { $in: ["src-1"] } },
      expect.any(Object),
    );

    const staleRes = await recoverStale({ staleMinutes: 15, includeRecent: true });
    expect(staleRes.recovered).toBe(1);
    expect(staleRes.runIds).toEqual(["stale-1"]);
    expect(mocksWithRun.pipelineRunUpdateOne).toHaveBeenCalledWith(
      { _id: "stale-1", status: RunStatus.running },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: RunStatus.failed,
          errorsCount: 1,
          summary: expect.objectContaining({
            existing: true,
            recoveryReason: "interrupted_on_restart",
          }),
        }),
      }),
    );

    // Active run interrupted on shutdown
    vi.resetModules();
    let releaseIngest!: () => void;
    const ingestGate = new Promise<void>((resolve) => {
      releaseIngest = resolve;
    });
    const shutdownMocks = setupPipelineMocks({
      ingestImpl: async () => {
        await ingestGate;
        return { itemsIngested: 0, errorsCount: 0, sources: [], sourceIdsForDue: [] };
      },
    });
    const {
      startPipelineRunAsync: startPending,
      recoverActiveRunsOnShutdown: recoverShutdown,
    } = await import("../src/services/pipeline.js");

    await startPending({ runId: "run-active-shutdown" });
    const shutdownRes = await recoverShutdown();
    expect(shutdownRes).toEqual({ recovered: 1, runIds: ["run-active-shutdown"] });
    expect(shutdownMocks.pipelineLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-active-shutdown",
        level: "error",
        message: "Run marked failed on graceful process shutdown.",
      }),
    );
    releaseIngest();
    await new Promise((r) => setTimeout(r, 15));
  });
});
