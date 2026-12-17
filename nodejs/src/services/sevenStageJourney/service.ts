import { ArticleStatus, type ArticleRecord } from "../../domain/persistence.js";
import type { ChannelMode, ChannelPlatform } from "../channels/ports.js";
import {
  EngagementAnalyticsService,
  type EngagementMetricsFetcherPort,
  type EngagementOutboxEvent,
  type IngestEngagementResult,
  type NormalizedEngagementMetric,
} from "../engagementAnalytics/index.js";
import { runIngestionApplication } from "../ingestion/application.js";
import type { IngestionRawItemInput, IngestionSource } from "../ingestion/types.js";
import {
  MediaPipelineService,
  type MediaPipelineRun,
  type MediaRunStore,
  type MediaStageWorker,
} from "../mediaPipeline/index.js";
import type { PublishingDailyPostRecord } from "../publishing/ports.js";
import { PublishingApplicationService } from "../publishing/service.js";
import {
  SHORTS_PLATFORMS,
  SHORTS_PLATFORM_CHANNEL,
  SHORTS_PLATFORM_OFFICIAL_API,
  ShortsPublishError,
  ShortsPublishingService,
  buildShortPackageFromMediaRun,
  shortsApprovalConfirmationPhrase,
  type CloudEventsOutboxRecord,
  type ShortsPlatform,
  type ShortsPublishResult,
  type ShortsPublisherPort,
} from "../shortsPublishing/index.js";
import {
  XPublisherService,
  resolveXPublisherConfigFromEnv,
  type XBudgetLedgerPort,
  type XMediaAndPostTransportPort,
  type XSpendLedgerEntry,
  type XVaultTokenProviderPort,
} from "../xPublisher/index.js";
import {
  SEVEN_STAGE_JOURNEY_LIMITS,
  type SevenStageJourneyInput,
  type SevenStageJourneyResult,
} from "./types.js";

function createInMemoryMediaStore(): MediaRunStore {
  const runs = new Map<string, MediaPipelineRun>();
  const byKey = new Map<string, string>();
  return {
    async get(id) {
      return runs.get(id) ?? null;
    },
    async put(run) {
      runs.set(run.id, structuredClone(run));
      if (run.idempotencyKey) {
        byKey.set(run.idempotencyKey, run.id);
      }
    },
    async findByIdempotencyKey(key) {
      const id = byKey.get(key);
      return id ? (runs.get(id) ?? null) : null;
    },
    async list(limit = 20) {
      return [...runs.values()].slice(0, limit);
    },
  };
}

function createFakeMediaWorker(): MediaStageWorker {
  return {
    async run(stage) {
      if (stage === "script_dialogue") {
        return {
          turns: [
            {
              role: "questioner",
              theme: "giris",
              text: "BYD 1000kW şarj hamlesi filolara ne getiriyor?",
              head: "giris",
              sub: "ne",
              optional: false,
            },
            {
              role: "anchor",
              theme: "ozet",
              text: "BYD bugün Türkiye genelinde elektrikli ticari filolar için 1000kW megawatt hızlı şarj altyapısını devreye alıyor.",
              head: "ozet",
              sub: "detay",
              optional: false,
              fiveN1k: ["ne", "kim", "nerede", "ne_zaman", "neden", "nasil"],
              durationS: 18,
            },
          ],
          script_text: "BYD bugün Türkiye genelinde elektrikli ticari filolar için 1000kW megawatt hızlı şarj altyapısını devreye alıyor.",
        };
      }
      if (stage === "render_9x16") {
        return {
          output_path: "dry-run/shorts-9x16.mp4",
          renditions: [
            {
              profile: "shorts_9x16",
              width: 1080,
              height: 1920,
              durationS: 32,
            },
          ],
        };
      }
      return {};
    },
  };
}

function createFakeShortPublisher(
  platform: ShortsPlatform,
  onLiveAttempt?: (channel: string) => void,
): ShortsPublisherPort {
  return {
    platform,
    channel: SHORTS_PLATFORM_CHANNEL[platform],
    officialApi: SHORTS_PLATFORM_OFFICIAL_API[platform],
    async publish({ short, hashtags, mode }) {
      if (mode === "live") {
        onLiveAttempt?.(platform);
        throw new Error(`live_outbound_blocked_in_den80:${platform}`);
      }
      return {
        platform,
        channel: SHORTS_PLATFORM_CHANNEL[platform],
        officialApi: SHORTS_PLATFORM_OFFICIAL_API[platform],
        mode: "dry-run",
        dryRun: true,
        status: "dry_run_recorded",
        externalPostId: `dry_${platform}_${short.shortId}`,
        appliedHashtags: hashtags,
        captionText: short.captions.map((c) => c.text).join(" "),
      };
    },
  };
}

function createFakeXDependencies(onLiveAttempt?: (channel: string) => void): {
  tokenProvider: XVaultTokenProviderPort;
  transport: XMediaAndPostTransportPort;
  budgetLedger: XBudgetLedgerPort;
} {
  const spendEntries: XSpendLedgerEntry[] = [];
  const tokenProvider: XVaultTokenProviderPort = {
    async getValidAccessToken() {
      return {
        accessToken: "fake-vault-token",
        expiresAt: "2099-01-01T00:00:00.000Z",
        tokenVersion: 1,
        connectionId: "den80-conn",
      };
    },
    async forceRefreshAccessToken() {
      return {
        accessToken: "fake-vault-token-refreshed",
        expiresAt: "2099-01-01T00:00:00.000Z",
        tokenVersion: 2,
        connectionId: "den80-conn",
      };
    },
  };
  const failOnLive = async (op: string): Promise<never> => {
    onLiveAttempt?.(`x:${op}`);
    throw new Error(`live_x_call_blocked_in_den80:${op}`);
  };
  const transport: XMediaAndPostTransportPort = {
    initializeMediaUpload: () => failOnLive("media_init"),
    appendMediaChunk: () => failOnLive("media_append"),
    finalizeMediaUpload: () => failOnLive("media_finalize"),
    getMediaUploadStatus: () => failOnLive("media_status"),
    createTweet: () => failOnLive("post_create"),
    getOwnTweetMetrics: () => failOnLive("own_post_read"),
  };
  const budgetLedger: XBudgetLedgerPort = {
    async getCumulativeSpendUsd(scope) {
      return spendEntries
        .filter((e) => e.scope === scope)
        .reduce((acc, e) => acc + e.costUsd, 0);
    },
    async recordSpend(entry) {
      spendEntries.push(entry);
    },
  };
  return { tokenProvider, transport, budgetLedger };
}

function createFakeEngagementFetcher(
  platform: ChannelPlatform,
  shortId: string,
  now: Date,
): EngagementMetricsFetcherPort {
  return {
    platform,
    officialApi: `${platform}-official-api`,
    async fetchMetrics() {
      return [
        {
          externalPostId: `dry_${platform}_${shortId}`,
          contentId: shortId,
          publishedAt: now.toISOString(),
          views: 1200,
          likes: 95,
          comments: 14,
          shares: 18,
          reach: 980,
          followersAtSnapshot: 4500,
        },
      ];
    },
  };
}

/**
 * Executes all 7 Daily EV News stages end-to-end with in-memory/fake adapters,
 * holding every outbound dispatch at the DEN-62 approval gate and asserting zero live posts.
 */
export async function runSevenStageDryRunJourney(
  input: SevenStageJourneyInput,
): Promise<SevenStageJourneyResult> {
  const runId = String(input.runId ?? "").trim();
  if (!runId) {
    throw new Error("runId is required");
  }
  if (input.dryRun === false) {
    throw new Error("dry_run_required: DEN-80 journey cannot disable dryRun mode");
  }

  const now = input.now ?? new Date("2026-12-17T12:00:00.000Z");
  let realPostsSent = 0;
  const trackLiveAttempt = (channel: string) => {
    realPostsSent += 1;
    input.onLiveOutboundAttempt?.(channel);
  };

  // Stage 1: Collect
  const rawItems: IngestionRawItemInput[] = [];
  const fakeSource: IngestionSource = {
    id: "src-den80-rss",
    name: "DEN-80 Synthetic EV Feed",
    sourceType: "rss",
    pollingMinutes: 60,
    lastFetchedAt: new Date(now.getTime() - 2 * 3_600_000),
    consecutiveFailures: 0,
    config: { url: "https://ev-news.example/rss.xml", minSignalScore: 0 },
  };
  const collectResult = await runIngestionApplication({
    runId: `${input.runId}-collect`,
    lookbackDays: 3,
    respectPolling: false,
    requestRateLimitMs: 0,
    connectors: {
      rss: async () => ({
        records: [
          {
            externalId: "den80-item-1",
            title: "BYD announces 1000kW megawatt EV battery charging rollout in Turkiye",
            url: "https://ev-news.example/byd-1000kw-turkiye",
            summary: "Electric vehicle megawatt charging network expansion.",
            publishedAt: new Date(now.getTime() - 3_600_000),
            payload: { domain: "ev_charging" },
          },
        ].slice(0, SEVEN_STAGE_JOURNEY_LIMITS.maxCollectedItemsPerRun),
        warnings: [],
        errors: [],
      }),
    },
    persistence: {
      async listEnabledSources() {
        return [fakeSource];
      },
      async appendRawItem(item) {
        rawItems.push(item);
        return { id: `raw-${rawItems.length}`, created: true };
      },
      async updateSourceConfig() {},
      async recordSourceAttempt() {},
    },
    logger: { async logStep() {} },
    normalizeUrl: (u) => u.trim(),
    now,
    delay: async () => {},
  });

  const collected = rawItems[0];
  if (!collected) {
    throw new Error("DEN-80 collect stage produced zero items");
  }

  // Stage 2: Newsletter & Daily Post Assembly
  const articles: ArticleRecord[] = [
    {
      id: "65a7b8c9d0e1f2a3b4c50001",
      rawItemId: "raw-1",
      sourceId: fakeSource.id,
      clusterId: null,
      title: collected.title,
      url: collected.url,
      normalizedUrl: collected.normalizedUrl,
      canonicalDomain: "ev-news.example",
      publishedAt: collected.publishedAt,
      summary: collected.summary,
      fullText: collected.summary,
      topic: "EV",
      tags: ["EV"],
      is2026Trend: true,
      language: "tr",
      status: ArticleStatus.new,
      relevanceScore: 95,
      createdAt: now,
      updatedAt: now,
    },
  ];
  let dailyPost: PublishingDailyPostRecord | null = null;
  const dailyItems: Array<{ articleId: string; position: number }> = [];
  const drafts: Array<Record<string, unknown>> = [];

  const publishingService = new PublishingApplicationService(
    {
      async findDailyPostByDate() {
        return dailyPost;
      },
      async deleteDailyPost() {
        dailyPost = null;
      },
      async listDailyPostItems() {
        return dailyItems;
      },
      async listArticlesByIds(ids) {
        return articles.filter((a) => ids.includes(a.id));
      },
      async listArticlesWithinWindow() {
        return articles;
      },
      async listDedupClusters() {
        return [];
      },
      async updateArticleRelevance() {},
      async transitionArticleToSelected() {},
      async enrichArticle() {},
      async createDailyPost(args) {
        dailyPost = {
          id: `${input.runId}-daily-post`,
          headline: args.headline,
          contentMarkdown: args.contentMarkdown,
          contentText: args.contentText,
          metadata: args.metadata,
        };
        return {
          id: dailyPost.id,
          headline: dailyPost.headline,
          contentMarkdown: dailyPost.contentMarkdown,
          contentText: dailyPost.contentText,
        };
      },
      async createDailyPostItem(args) {
        dailyItems.push({ articleId: args.articleId, position: args.position });
      },
    },
    {
      scoreArticle: () => 95,
      selectTopArticles: (items, _sizes, _min, max) => items.slice(0, max),
    },
    {
      async generateDailyPost(selected) {
        return {
          headline: `EV Haberleri: ${selected[0]?.title ?? "Günün Özeti"}`,
          markdown: `# EV Haberleri\n\n- ${selected[0]?.title} ([Kaynak](${selected[0]?.url}))`,
          text: `${selected[0]?.title} Kaynak: ${selected[0]?.url}`,
          provider: "fake-den80-provider",
          promptSnapshot: { template: "fake-den80-prompt", selectedCount: selected.length },
        };
      },
    },
    {
      async upsertPipelineDraft(args) {
        drafts.push(args as unknown as Record<string, unknown>);
      },
    },
  );

  const newsletterResult = await publishingService.runDailyPublishing({
    runId: `${input.runId}-publish-draft`,
    lookbackDays: 3,
    dailyItemsMin: 1,
    dailyItemsMax: 5,
    dailyItemsTarget: 1,
    outputLanguage: "tr",
    forcePost: true,
    now,
  });

  // Stage 3: Video Media Pipeline (dry-run, publish disabled)
  const mediaService = new MediaPipelineService(createInMemoryMediaStore(), createFakeMediaWorker());
  const mediaRun = await mediaService.start({
    trigger: "manual",
    idempotencyKey: `${input.runId}-media`,
    publishEnabled: false,
    workDir: "/tmp/den80-dry-run-noop",
    dialogueSources: [collected.url, "https://ev-news.example/source-2"],
  });
  if (mediaRun.status === "failed") {
    const failedStage = mediaRun.stages.find((s) => s.status === "failed");
    throw new Error(`DEN-80 media stage failed (${failedStage?.name ?? "unknown"}): ${failedStage?.error ?? "unknown error"}`);
  }

  // Stage 4: Vertical 9:16 Shorts Packaging
  const rawShortPkg = buildShortPackageFromMediaRun(mediaRun, {
    articleId: articles[0].id,
    sourceUrl: collected.url,
    hook: "BYD 1000kW şarj Türkiye filoları için tanıtıldı",
    hashtags: ["EV", "Turkiye"],
  });
  const safeSlug = runId.replace(/[^a-zA-Z0-9_-]/g, "-");
  const safeAlphaSlug = safeSlug.replace(/[0-9]/g, (d) => String.fromCharCode(97 + Number(d)));
  const shortPkg = {
    ...rawShortPkg,
    shortId: `short-${safeAlphaSlug}`,
    sourceRunId: `run-${safeAlphaSlug}`,
  };

  // Stage 5 & Stage 6: DEN-62 Gate + 4-Platform Shorts & X Dry-Run Publishers
  const idempotencyRecords = new Map<string, ShortsPublishResult>();
  const outboxRecords: CloudEventsOutboxRecord[] = [];
  const shortsService = new ShortsPublishingService(
    {
      youtube_shorts: createFakeShortPublisher("youtube_shorts", trackLiveAttempt),
      instagram_reels: createFakeShortPublisher("instagram_reels", trackLiveAttempt),
      tiktok: createFakeShortPublisher("tiktok", trackLiveAttempt),
      x: createFakeShortPublisher("x", trackLiveAttempt),
    },
    {
      channelModes: {
        async getChannelMode(): Promise<ChannelMode> {
          return "dry-run";
        },
      },
      idempotency: {
        async findByIdempotencyKey(key) {
          return idempotencyRecords.get(key) ?? null;
        },
        async save(key, res) {
          idempotencyRecords.set(key, res);
        },
      },
      outbox: {
        async enqueue(event) {
          outboxRecords.push(event);
        },
      },
      now: () => now,
    },
  );

  if (!input.humanApprovalGranted) {
    let capturedGateCode: string | null = null;
    try {
      await shortsService.publish({
        idempotencyKey: `${input.runId}-shorts-unapproved`,
        short: shortPkg,
        requestedMode: "dry-run",
        forceDryRun: true,
        approval: {
          status: "pending_approval",
          approvedBy: null,
          approvedAt: null,
          confirmationPhrase: null,
        },
      });
    } catch (error) {
      if (error instanceof ShortsPublishError && error.code === "human_approval_required") {
        capturedGateCode = error.code;
      } else {
        throw error;
      }
    }
    if (capturedGateCode !== "human_approval_required") {
      throw new Error("DEN-62 human approval gate failed to block unapproved Shorts dispatch");
    }

    return {
      runId: input.runId,
      dryRun: true,
      stages: {
        collect: { status: "completed", ingestedItems: collectResult.itemsIngested, errorsCount: collectResult.errorsCount },
        newsletter: {
          status: "draft_created",
          dailyPostId: newsletterResult.generatedPostId ?? `${input.runId}-daily-post`,
          selectedCount: newsletterResult.selectedCount,
          itemCount: dailyItems.length,
        },
        video: { status: "completed", mediaRunId: mediaRun.id, pipelineStatus: mediaRun.status, outputPath: mediaRun.outputPath },
        shorts: { status: "packaged", shortId: shortPkg.shortId, shortReady: true, aspectRatio: shortPkg.aspectRatio },
        gate: {
          status: "held_for_human_approval",
          approvalRequired: true,
          gateErrorCode: capturedGateCode,
        },
        publish: {
          status: "blocked_at_gate",
          blockedByGate: true,
          dryRunDispatches: 0,
          platforms: [],
          xThreadDryRun: false,
          xPostedLive: false,
        },
        metrics: {
          status: "skipped_unapproved",
          totalPlatformsRecorded: 0,
          platforms: [],
          totalReach: 0,
          outboxEventsEmitted: outboxRecords.length,
        },
      },
      outbound: {
        realPostsSent,
        dryRunDispatches: 0,
      },
    };
  }

  const approver = (input.approvedBy || "den-operator").trim();
  const shortsPublishResult = await shortsService.publish({
    idempotencyKey: `${input.runId}-shorts-approved`,
    short: shortPkg,
    platforms: [...SHORTS_PLATFORMS].slice(0, SEVEN_STAGE_JOURNEY_LIMITS.maxPlatformsPerRun),
    requestedMode: "dry-run",
    forceDryRun: true,
    approval: {
      status: "approved",
      approvedBy: approver,
      approvedAt: now.toISOString(),
      confirmationPhrase: shortsApprovalConfirmationPhrase(shortPkg.shortId),
    },
  });

  // Also execute DEN-100 X Publisher in explicit dry-run mode (never live)
  const xConfig = {
    ...resolveXPublisherConfigFromEnv({
      PUBLISHER_MODE: "dry-run",
      PUBLISHER_LIVE_ENABLED: "false",
    }),
    mode: "dry-run" as const,
    publisherLiveEnabled: false,
  };
  const xDeps = createFakeXDependencies(trackLiveAttempt);
  const xPublisher = new XPublisherService({
    config: xConfig,
    liveAuthorized: false,
    tokenProvider: xDeps.tokenProvider,
    transport: xDeps.transport,
    budgetLedger: xDeps.budgetLedger,
  });
  const xPublishResult = await xPublisher.publishPackage({
    actorOpId: `den80-${input.runId}`,
    mainText: "BYD Türkiye filoları için 1000kW şarj altyapısı genişliyor.",
    videoBytes: Buffer.from("fake-mp4-video-payload"),
    replyText: `Kaynak detayları: ${collected.url}`,
    sourceUrl: collected.url,
  });
  if (xPublishResult.posted) {
    realPostsSent += 1;
  }

  // Stage 7: Engagement Metrics Ingestion & Dashboard Summary
  const metricSnapshots: NormalizedEngagementMetric[] = [];
  const engagementIdem = new Map<string, IngestEngagementResult>();
  const engagementOutbox: EngagementOutboxEvent[] = [];
  const analyticsService = new EngagementAnalyticsService(
    {
      x: createFakeEngagementFetcher("x", shortPkg.shortId, now),
      youtube: createFakeEngagementFetcher("youtube", shortPkg.shortId, now),
      instagram: createFakeEngagementFetcher("instagram", shortPkg.shortId, now),
      tiktok: createFakeEngagementFetcher("tiktok", shortPkg.shortId, now),
    },
    {
      rateLimiter: {
        async consumeToken() {
          return { allowed: true, remaining: 99, resetAt: now.toISOString(), limit: 100 };
        },
      },
      store: {
        async saveSnapshots(snaps) {
          metricSnapshots.push(...snaps);
        },
        async listSnapshots() {
          return metricSnapshots;
        },
      },
      idempotency: {
        async findByKey(key) {
          return engagementIdem.get(key) ?? null;
        },
        async save(key, res) {
          engagementIdem.set(key, res);
        },
      },
      outbox: {
        async enqueue(evt) {
          engagementOutbox.push(evt);
        },
      },
      now: () => now,
    },
  );

  const metricsResult = await analyticsService.ingest({
    idempotencyKey: `${input.runId}-metrics`,
    windowStart: new Date(now.getTime() - 24 * 3_600_000).toISOString(),
    windowEnd: now.toISOString(),
    forceDryRun: true,
    platforms: (["x", "youtube", "instagram", "tiktok"] as ChannelPlatform[]).slice(
      0,
      SEVEN_STAGE_JOURNEY_LIMITS.maxPlatformsPerRun,
    ),
  });

  return {
    runId: input.runId,
    dryRun: true,
    stages: {
      collect: {
        status: "completed",
        ingestedItems: collectResult.itemsIngested,
        errorsCount: collectResult.errorsCount,
      },
      newsletter: {
        status: "draft_created",
        dailyPostId: newsletterResult.generatedPostId ?? `${input.runId}-daily-post`,
        selectedCount: newsletterResult.selectedCount,
        itemCount: dailyItems.length,
      },
      video: {
        status: "completed",
        mediaRunId: mediaRun.id,
        pipelineStatus: mediaRun.status,
        outputPath: mediaRun.outputPath,
      },
      shorts: {
        status: "packaged",
        shortId: shortPkg.shortId,
        shortReady: true,
        aspectRatio: shortPkg.aspectRatio,
      },
      gate: {
        status: "approved_dry_run",
        approvalRequired: true,
        gateErrorCode: null,
      },
      publish: {
        status: "completed_dry_run",
        blockedByGate: false,
        dryRunDispatches: shortsPublishResult.results.length,
        platforms: shortsPublishResult.results.map((r) => r.platform),
        xThreadDryRun: xPublishResult.dryRun && !xPublishResult.posted,
        xPostedLive: xPublishResult.posted,
      },
      metrics: {
        status: "completed",
        totalPlatformsRecorded: metricsResult.dashboard.platforms.length,
        platforms: metricsResult.dashboard.platforms.map((p) => p.platform),
        totalReach: metricsResult.dashboard.totalReach,
        outboxEventsEmitted: outboxRecords.length + engagementOutbox.length,
      },
    },
    outbound: {
      realPostsSent,
      dryRunDispatches: shortsPublishResult.results.length,
    },
  };
}
