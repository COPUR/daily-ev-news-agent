import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ArticleStatus, Topic } from "../src/domain/persistence.js";

const MOCKED_MODULES = [
  "../src/infrastructure/mongodb/models.js",
  "../src/services/enrichment.js",
] as const;

let envSnapshot: NodeJS.ProcessEnv = {};

beforeAll(() => {
  envSnapshot = { ...process.env };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  for (const mod of MOCKED_MODULES) {
    vi.doUnmock(mod);
  }
  vi.resetModules();
});

afterAll(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in envSnapshot)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(envSnapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  for (const mod of MOCKED_MODULES) {
    vi.doUnmock(mod);
  }
  vi.resetModules();
});

async function loadHarness() {
  vi.resetModules();

  const dedupFindOneLean = vi.fn(async () => null);
  const dedupFindOneAndUpdateLean = vi.fn(async () => null);
  const DedupRunModel = {
    aggregate: vi.fn(async () => []),
    findOne: vi.fn(() => ({
      sort: vi.fn(() => ({
        lean: dedupFindOneLean,
      })),
    })),
    findOneAndUpdate: vi.fn(() => ({
      lean: dedupFindOneAndUpdateLean,
    })),
  };

  const dailyPostFindOneLean = vi.fn(async () => null);
  const dailyPostFindByIdLean = vi.fn(async () => null);
  const DailyPostModel = {
    findOne: vi.fn(() => ({
      select: vi.fn(() => ({
        lean: dailyPostFindOneLean,
      })),
    })),
    deleteOne: vi.fn(async () => ({ deletedCount: 1 })),
    findById: vi.fn(() => ({
      select: vi.fn(() => ({
        lean: dailyPostFindByIdLean,
      })),
    })),
    create: vi.fn(async (doc: Record<string, unknown>) => ({ _id: "post-new", ...doc })),
    updateOne: vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 })),
  };

  const articleFindLean = vi.fn(async () => []);
  const articleFindByIdLean = vi.fn(async () => null);
  const ArticleModel = {
    find: vi.fn(() => ({
      lean: articleFindLean,
      sort: vi.fn(() => ({
        lean: articleFindLean,
      })),
    })),
    findById: vi.fn(() => ({
      select: vi.fn(() => ({
        lean: articleFindByIdLean,
      })),
    })),
    updateOne: vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 })),
  };

  const clusterFindLean = vi.fn(async () => []);
  const DedupClusterModel = {
    find: vi.fn(() => ({
      select: vi.fn(() => ({
        lean: clusterFindLean,
      })),
    })),
  };

  const enrichArticle = vi.fn(async () => undefined);

  vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
    DedupRunModel,
    DailyPostModel,
    ArticleModel,
    DedupClusterModel,
  }));
  vi.doMock("../src/services/enrichment.js", () => ({
    enrichArticle,
  }));

  const [{ DedupEngineMongoRepository }, { PublishingMongooseAdapter }] = await Promise.all([
    import("../src/services/dedupEngine/repository.js"),
    import("../src/services/publishing/mongooseAdapter.js"),
  ]);

  return {
    dedupRepo: new DedupEngineMongoRepository(),
    publishingAdapter: new PublishingMongooseAdapter(),
    DedupRunModel,
    DailyPostModel,
    ArticleModel,
    DedupClusterModel,
    enrichArticle,
    lean: {
      dedupFindOneLean,
      dedupFindOneAndUpdateLean,
      dailyPostFindOneLean,
      dailyPostFindByIdLean,
      articleFindLean,
      articleFindByIdLean,
      clusterFindLean,
    },
  };
}

describe("DedupEngineMongoRepository coverage", () => {
  it("exposes schema descriptor and handles empty and populated stats", async () => {
    const { dedupRepo, DedupRunModel } = await loadHarness();

    const schema = dedupRepo.getSchemaDescriptor();
    expect(schema).toEqual({
      schemaVersion: 2,
      schemaName: "dedup_engine/v2",
      modelingStrategy: "aggregate-document",
      collections: [
        {
          name: "dedup_runs",
          purpose: "Bounded execution aggregates with compact candidate fingerprints, clusters, membership, and event evidence.",
          primaryKey: "runId",
          foreignKeys: [],
        },
      ],
    });

    await expect(dedupRepo.getStats()).resolves.toEqual({
      storageCollection: "dedup_runs",
      runCount: 0,
      candidateFingerprintCount: 0,
      clusterCount: 0,
      clusterMemberCount: 0,
      eventCount: 0,
      updatedAt: new Date(0).toISOString(),
    });

    const updated = new Date("2026-02-26T10:15:00.000Z");
    DedupRunModel.aggregate.mockResolvedValueOnce([
      {
        runCount: 3,
        candidateFingerprintCount: 12,
        clusterCount: 5,
        clusterMemberCount: 9,
        eventCount: 15,
        updatedAt: updated,
      },
    ] as any);

    await expect(dedupRepo.getStats()).resolves.toEqual({
      storageCollection: "dedup_runs",
      runCount: 3,
      candidateFingerprintCount: 12,
      clusterCount: 5,
      clusterMemberCount: 9,
      eventCount: 15,
      updatedAt: updated.toISOString(),
    });
  });

  it("loads latest run or returns null when absent", async () => {
    const { dedupRepo, lean } = await loadHarness();

    await expect(dedupRepo.getLatestRun()).resolves.toBeNull();

    const d1 = new Date("2026-02-23T00:00:00.000Z");
    const d2 = new Date("2026-02-26T10:00:00.000Z");
    const d3 = new Date("2026-02-26T10:01:00.000Z");
    lean.dedupFindOneLean.mockResolvedValueOnce({
      runId: "run-9",
      status: "failed",
      trigger: "api",
      days: 3,
      cutoffAt: d1,
      startedAt: d2,
      finishedAt: d3,
      candidateCount: 4,
      clusterCount: 2,
      duplicatesCount: 2,
      error: "boom",
      createdAt: d2,
      updatedAt: d3,
    } as any);

    await expect(dedupRepo.getLatestRun()).resolves.toEqual({
      runId: "run-9",
      status: "failed",
      trigger: "api",
      days: 3,
      cutoffIso: d1.toISOString(),
      startedAt: d2.toISOString(),
      finishedAt: d3.toISOString(),
      candidateCount: 4,
      clusterCount: 2,
      duplicatesCount: 2,
      error: "boom",
      createdAt: d2.toISOString(),
      updatedAt: d3.toISOString(),
    });
  });

  it("validates runId and timestamps, then persists candidates, clusters, and events", async () => {
    const { dedupRepo, DedupRunModel, lean } = await loadHarness();

    const baseInput = {
      summary: {
        runId: "run-42",
        status: "success" as const,
        trigger: "pipeline" as const,
        days: 3,
        cutoffIso: "2026-02-23T00:00:00.000Z",
        startedAt: "2026-02-26T08:00:00.000Z",
        finishedAt: "2026-02-26T08:01:00.000Z",
        candidateCount: 1,
        clusterCount: 1,
        duplicatesCount: 0,
        error: null,
      },
      candidates: [
        {
          id: "art-1",
          normalizedUrl: "https://example.com/1",
          title: "EV News",
          content: "body",
          publishedAt: new Date("2026-02-25T12:00:00.000Z"),
          tokens: new Set(["ev"]),
          simhash: 255n,
          embedding: [0.1, 0.2, 0.3],
        },
      ],
      clusters: [
        {
          primaryId: "art-1",
          members: ["art-1", "art-2"],
          reasons: ["url", "url", "simhash"],
        },
      ],
      events: [
        {
          topic: "dedup.run.completed" as const,
          payload: { ok: true },
        },
        {
          eventId: "evt-explicit",
          idempotencyKey: "idem-1",
          topic: "dedup.clustering.completed" as const,
          aggregateId: "agg-1",
          correlationId: "corr-1",
          version: 0,
          payload: { count: 1 },
          occurredAt: "2026-02-26T08:00:30.000Z",
        },
      ],
    };

    await expect(
      dedupRepo.persistRun({
        ...baseInput,
        summary: { ...baseInput.summary, runId: "  " },
      }),
    ).rejects.toThrow("runId is required.");

    await expect(
      dedupRepo.persistRun({
        ...baseInput,
        summary: { ...baseInput.summary, startedAt: "not-a-date" },
      }),
    ).rejects.toThrow("Invalid dedup timestamp: not-a-date");

    const now = new Date("2026-02-26T08:01:00.000Z");
    lean.dedupFindOneAndUpdateLean.mockResolvedValueOnce({
      runId: "run-42",
      status: "success",
      trigger: "pipeline",
      days: 3,
      cutoffAt: new Date("2026-02-23T00:00:00.000Z"),
      startedAt: new Date("2026-02-26T08:00:00.000Z"),
      finishedAt: now,
      candidateCount: 1,
      clusterCount: 1,
      duplicatesCount: 0,
      error: null,
      createdAt: now,
      updatedAt: now,
    } as any);

    const saved = await dedupRepo.persistRun(baseInput);
    expect(saved.runId).toBe("run-42");
    expect(saved.error).toBeNull();

    const updateDoc = (DedupRunModel.findOneAndUpdate.mock.calls[0][1] as any).$set;
    expect(updateDoc.candidates).toEqual([
      {
        articleId: "art-1",
        normalizedUrl: "https://example.com/1",
        title: "EV News",
        contentHash: "255",
        publishedAt: new Date("2026-02-25T12:00:00.000Z"),
        simhashHex: "00000000000000ff",
        embeddingDim: 3,
      },
    ]);
    expect(updateDoc.clusters).toEqual([
      {
        clusterIndex: 1,
        primaryArticleId: "art-1",
        memberArticleIds: ["art-1", "art-2"],
        methodSummary: "url, simhash",
      },
    ]);
    expect(updateDoc.events[0]).toMatchObject({
      eventId: "run-42_event_1",
      idempotencyKey: "run-42_event_1",
      aggregateId: "run-42",
      correlationId: "run-42",
      version: 1,
      payload: { ok: true },
    });
    expect(updateDoc.events[1]).toMatchObject({
      eventId: "evt-explicit",
      idempotencyKey: "idem-1",
      aggregateId: "agg-1",
      correlationId: "corr-1",
      version: 1,
      occurredAt: new Date("2026-02-26T08:00:30.000Z"),
    });
  });
});

describe("PublishingMongooseAdapter coverage", () => {
  it("finds, deletes, creates, lists items, and appends daily post items", async () => {
    const { publishingAdapter, DailyPostModel, lean } = await loadHarness();

    await expect(publishingAdapter.findDailyPostByDate("2026-02-26")).resolves.toBeNull();

    lean.dailyPostFindOneLean.mockResolvedValueOnce({
      _id: "dp-1",
      headline: "Daily EV",
      contentMarkdown: "# Daily EV",
      contentText: "Daily EV",
      metadata: { output_language: "en" },
    } as any);
    await expect(publishingAdapter.findDailyPostByDate("2026-02-26")).resolves.toEqual({
      id: "dp-1",
      headline: "Daily EV",
      contentMarkdown: "# Daily EV",
      contentText: "Daily EV",
      metadata: { output_language: "en" },
    });

    lean.dailyPostFindOneLean.mockResolvedValueOnce({
      _id: "dp-2",
      headline: "Daily EV 2",
      contentMarkdown: "# Daily EV 2",
      contentText: "Daily EV 2",
      metadata: "invalid-non-object",
    } as any);
    await expect(publishingAdapter.findDailyPostByDate("2026-02-27")).resolves.toMatchObject({
      id: "dp-2",
      metadata: null,
    });

    await publishingAdapter.deleteDailyPost("dp-1");
    expect(DailyPostModel.deleteOne).toHaveBeenCalledWith({ _id: "dp-1" });

    // listDailyPostItems null & sorted
    await expect(publishingAdapter.listDailyPostItems("dp-missing")).resolves.toEqual([]);
    lean.dailyPostFindByIdLean.mockResolvedValueOnce({
      items: [
        { articleId: "a-2", position: 2 },
        { articleId: "a-1", position: 1 },
      ],
    } as any);
    await expect(publishingAdapter.listDailyPostItems("dp-1")).resolves.toEqual([
      { articleId: "a-1", position: 1 },
      { articleId: "a-2", position: 2 },
    ]);

    const created = await publishingAdapter.createDailyPost({
      postDate: "2026-02-26",
      headline: "Headline",
      contentMarkdown: "# Headline",
      contentText: "Headline",
      generatedBy: "unit-test",
      metadata: { runId: "r-1" },
    });
    expect(created).toEqual({
      id: "post-new",
      headline: "Headline",
      contentMarkdown: "# Headline",
      contentText: "Headline",
    });

    await publishingAdapter.createDailyPostItem({
      postId: "post-new",
      articleId: "a-1",
      position: 1,
      rationale: "top story",
    });
    expect(DailyPostModel.updateOne).toHaveBeenCalledWith(
      {
        _id: "post-new",
        "items.position": { $ne: 1 },
        "items.articleId": { $ne: "a-1" },
      },
      {
        $push: {
          items: { articleId: "a-1", position: 1, rationale: "top story" },
        },
      },
    );

    DailyPostModel.updateOne.mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 });
    await expect(
      publishingAdapter.createDailyPostItem({
        postId: "post-new",
        articleId: "a-1",
        position: 1,
        rationale: "dup",
      }),
    ).rejects.toThrow("Daily post post-new does not exist or already contains the item/position.");
  });

  it("lists articles by ids/window, maps dedup clusters, updates relevance, and delegates enrichment", async () => {
    const { publishingAdapter, ArticleModel, DedupClusterModel, enrichArticle, lean } = await loadHarness();

    await expect(publishingAdapter.listArticlesByIds([])).resolves.toEqual([]);
    expect(ArticleModel.find).not.toHaveBeenCalled();

    const now = new Date("2026-02-26T00:00:00.000Z");
    lean.articleFindLean.mockResolvedValueOnce([
      {
        _id: "art-1",
        sourceId: "src-1",
        title: "Solid State",
        url: "https://example.com/ssb",
        normalizedUrl: "https://example.com/ssb",
        publishedAt: now,
        topic: Topic.BATTERY,
        status: ArticleStatus.new,
        createdAt: now,
        updatedAt: now,
      },
    ] as any);
    const byIds = await publishingAdapter.listArticlesByIds(["art-1"]);
    expect(byIds).toHaveLength(1);
    expect(byIds[0].id).toBe("art-1");
    expect(byIds[0].topic).toBe(Topic.BATTERY);

    const startInclusive = new Date("2026-02-24T00:00:00.000Z");
    const endExclusive = new Date("2026-02-27T00:00:00.000Z");
    lean.articleFindLean.mockResolvedValueOnce([
      {
        _id: "art-2",
        sourceId: "src-2",
        title: "Window Story",
        url: "https://example.com/win",
        normalizedUrl: "https://example.com/win",
        publishedAt: now,
        topic: Topic.EV,
        status: ArticleStatus.new,
        createdAt: now,
        updatedAt: now,
      },
    ] as any);
    const windowed = await publishingAdapter.listArticlesWithinWindow({ startInclusive, endExclusive });
    expect(ArticleModel.find).toHaveBeenLastCalledWith({
      status: { $ne: ArticleStatus.ignored },
      publishedAt: { $gte: startInclusive, $lt: endExclusive },
    });
    expect(windowed.map((a) => a.id)).toEqual(["art-2"]);

    lean.clusterFindLean.mockResolvedValueOnce([
      { _id: "c-1", primaryArticleId: "art-1" },
      { _id: "c-2", primaryArticleId: null },
    ] as any);
    await expect(publishingAdapter.listDedupClusters()).resolves.toEqual([
      { id: "c-1", primaryArticleId: "art-1" },
      { id: "c-2", primaryArticleId: null },
    ]);
    expect(DedupClusterModel.find).toHaveBeenCalledWith({});

    await publishingAdapter.updateArticleRelevance({ articleId: "art-1", relevanceScore: 88.5 });
    expect(ArticleModel.updateOne).toHaveBeenCalledWith(
      { _id: "art-1" },
      { $set: { relevanceScore: 88.5 } },
    );

    await publishingAdapter.enrichArticle("art-1");
    expect(enrichArticle).toHaveBeenCalledWith("art-1");
  });

  it("transitions article status to selected and enforces invariants and matchedCount", async () => {
    const { publishingAdapter, ArticleModel, lean } = await loadHarness();

    await publishingAdapter.transitionArticleToSelected({
      articleId: "art-1",
      fromStatus: ArticleStatus.new,
    });
    expect(ArticleModel.updateOne).toHaveBeenCalledWith(
      { _id: "art-1" },
      { $set: { status: ArticleStatus.selected } },
    );

    // Invalid transition rejected before DB write
    vi.clearAllMocks();
    await expect(
      publishingAdapter.transitionArticleToSelected({
        articleId: "art-1",
        fromStatus: ArticleStatus.ignored,
      }),
    ).rejects.toThrow(/Invalid article status transition|status transition rejected/i);
    expect(ArticleModel.updateOne).not.toHaveBeenCalled();

    // Missing matched article throws
    ArticleModel.updateOne.mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 });
    await expect(
      publishingAdapter.transitionArticleToSelected({
        articleId: "art-missing",
        fromStatus: ArticleStatus.new,
      }),
    ).rejects.toThrow("Article art-missing was not found.");

    // Runtime fallback loads status via ArticleModel.findById when fromStatus is omitted
    lean.articleFindByIdLean.mockResolvedValueOnce({ status: ArticleStatus.duplicate } as any);
    await publishingAdapter.transitionArticleToSelected({
      articleId: "art-loaded",
      fromStatus: undefined as any,
    });
    expect(ArticleModel.findById).toHaveBeenCalledWith("art-loaded");
    expect(ArticleModel.updateOne).toHaveBeenCalledWith(
      { _id: "art-loaded" },
      { $set: { status: ArticleStatus.selected } },
    );

    lean.articleFindByIdLean.mockResolvedValueOnce(null);
    await expect(
      publishingAdapter.transitionArticleToSelected({
        articleId: "art-absent",
        fromStatus: undefined as any,
      }),
    ).rejects.toThrow("Article not found for status transition (id=art-absent)");
  });
});
