import { XBudgetCircuitBreaker } from "./budget.js";
import { validatePublishPackageContent } from "./guardrails.js";
import type {
  XBudgetLedgerPort,
  XMediaAndPostTransportPort,
  XVaultTokenProviderPort,
} from "./ports.js";
import type {
  XOwnPostMetrics,
  XPublishPackageInput,
  XPublishPackageResult,
  XPublisherConfig,
  XPublisherCostOperation,
} from "./types.js";

const DEFAULT_SLEEP = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class XApiStatusError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "XApiStatusError";
  }
}

export class XPublisherService {
  private readonly breaker: XBudgetCircuitBreaker;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly budgetScope: "test" | "total";

  constructor(
    private readonly deps: {
      config: XPublisherConfig;
      liveAuthorized?: boolean;
      budgetScope?: "test" | "total";
      tokenProvider: XVaultTokenProviderPort;
      transport: XMediaAndPostTransportPort;
      budgetLedger: XBudgetLedgerPort;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {
    this.breaker = new XBudgetCircuitBreaker(deps.budgetLedger, deps.config.budget);
    this.sleep = deps.sleep ?? DEFAULT_SLEEP;
    this.budgetScope = deps.budgetScope ?? (this.isLiveExecutionEnabled() ? "total" : "test");
  }

  private isLiveExecutionEnabled(): boolean {
    return (
      this.deps.config.mode === "live"
      && this.deps.config.publisherLiveEnabled === true
      && this.deps.liveAuthorized === true
    );
  }

  private async runWithVaultToken<T>(
    actorOpId: string,
    operation: XPublisherCostOperation,
    fn: (accessToken: string) => Promise<T>,
  ): Promise<{ value: T; chargedUsd: number }> {
    const opCost = this.breaker.costForOperation(operation);
    await this.breaker.assertCanSpend(this.budgetScope, opCost);

    const initialLease = await this.deps.tokenProvider.getValidAccessToken(actorOpId);
    try {
      const value = await fn(initialLease.accessToken);
      const chargedUsd = await this.breaker.recordSuccess(operation, 200, this.budgetScope);
      return { value, chargedUsd };
    } catch (error) {
      const status = Number((error as { statusCode?: number; status?: number } | null)?.statusCode || (error as { status?: number } | null)?.status || 500);
      if (status !== 401) {
        throw error;
      }
      const rotated = await this.deps.tokenProvider.forceRefreshAccessToken(actorOpId);
      const value = await fn(rotated.accessToken);
      const chargedUsd = await this.breaker.recordSuccess(operation, 200, this.budgetScope);
      return { value, chargedUsd };
    }
  }

  async publishPackage(input: XPublishPackageInput): Promise<XPublishPackageResult> {
    if (!Buffer.isBuffer(input.videoBytes) || input.videoBytes.byteLength === 0) {
      throw new Error("videoBytes must be a non-empty Buffer");
    }
    const { safeSourceUrl } = validatePublishPackageContent(input, {
      maxMainChars: this.deps.config.maxMainChars,
      maxHashtags: this.deps.config.maxHashtags,
      maxEmoji: this.deps.config.maxEmoji,
      forbiddenTerms: this.deps.config.forbiddenTerms,
    });

    const chunkBytes = this.deps.config.chunkBytes;
    const chunkCount = Math.ceil(input.videoBytes.byteLength / chunkBytes);
    const estimatedCostUsd = this.breaker.estimatePackageCostUsd({
      chunkCount,
      hasPoll: Boolean(input.poll),
    });

    await this.breaker.assertCanSpend(this.budgetScope, estimatedCostUsd);

    if (!this.isLiveExecutionEnabled()) {
      return {
        mode: "dry-run",
        dryRun: true,
        posted: false,
        chunkCount,
        mediaId: null,
        mainPostId: null,
        replyPostId: null,
        pollPostId: null,
        estimatedCostUsd,
        chargedCostUsd: 0,
        budgetSnapshot: await this.breaker.snapshot(),
      };
    }

    let chargedCostUsd = 0;
    const init = await this.runWithVaultToken(input.actorOpId, "media_init", (accessToken) =>
      this.deps.transport.initializeMediaUpload({
        accessToken,
        totalBytes: input.videoBytes.byteLength,
        mediaType: input.mediaType ?? "video/mp4",
        mediaCategory: input.mediaCategory ?? "tweet_video",
      }),
    );
    chargedCostUsd += init.chargedUsd;
    const mediaId = init.value.mediaId;

    for (let segmentIndex = 0; segmentIndex < chunkCount; segmentIndex += 1) {
      const start = segmentIndex * chunkBytes;
      const chunk = input.videoBytes.subarray(start, Math.min(start + chunkBytes, input.videoBytes.byteLength));
      const appendRes = await this.runWithVaultToken(input.actorOpId, "media_append", (accessToken) =>
        this.deps.transport.appendMediaChunk({
          accessToken,
          mediaId,
          segmentIndex,
          chunk,
        }),
      );
      chargedCostUsd += appendRes.chargedUsd;
    }

    const finRes = await this.runWithVaultToken(input.actorOpId, "media_finalize", (accessToken) =>
      this.deps.transport.finalizeMediaUpload({ accessToken, mediaId }),
    );
    chargedCostUsd += finRes.chargedUsd;

    let processing = finRes.value.processingInfo;
    let pollAttempts = 0;
    while (processing && (processing.state === "pending" || processing.state === "in_progress")) {
      if (pollAttempts >= this.deps.config.mediaPollMaxAttempts) {
        throw new Error(`X media ${mediaId} processing timed out after ${pollAttempts} status polls`);
      }
      pollAttempts += 1;
      await this.sleep(Math.max(0, (processing.checkAfterSecs ?? 2) * 1000));
      const statusRes = await this.runWithVaultToken(input.actorOpId, "media_status", (accessToken) =>
        this.deps.transport.getMediaUploadStatus({ accessToken, mediaId }),
      );
      chargedCostUsd += statusRes.chargedUsd;
      processing = statusRes.value.processingInfo;
    }
    if (processing?.state === "failed") {
      throw new Error(`X media ${mediaId} processing failed`);
    }

    const mainRes = await this.runWithVaultToken(input.actorOpId, "post_create", (accessToken) =>
      this.deps.transport.createTweet({
        accessToken,
        text: input.mainText.trim(),
        mediaIds: [mediaId],
      }),
    );
    chargedCostUsd += mainRes.chargedUsd;
    const mainPostId = mainRes.value.id;

    const replyRes = await this.runWithVaultToken(input.actorOpId, "post_with_url", (accessToken) =>
      this.deps.transport.createTweet({
        accessToken,
        text: input.replyText.includes(safeSourceUrl) ? input.replyText.trim() : `${input.replyText.trim()} ${safeSourceUrl}`,
        replyToTweetId: mainPostId,
      }),
    );
    chargedCostUsd += replyRes.chargedUsd;

    let pollPostId: string | null = null;
    if (input.poll) {
      const pollRes = await this.runWithVaultToken(input.actorOpId, "post_create", (accessToken) =>
        this.deps.transport.createTweet({
          accessToken,
          text: input.poll!.question.trim(),
          poll: {
            options: [...input.poll!.options.map((o) => o.trim())],
            durationMinutes: input.poll!.durationMinutes ?? this.deps.config.pollDurationMinutes,
          },
        }),
      );
      chargedCostUsd += pollRes.chargedUsd;
      pollPostId = pollRes.value.id;
    }

    return {
      mode: "live",
      dryRun: false,
      posted: true,
      chunkCount,
      mediaId,
      mainPostId,
      replyPostId: replyRes.value.id,
      pollPostId,
      estimatedCostUsd,
      chargedCostUsd: Math.round(chargedCostUsd * 1_000_000) / 1_000_000,
      budgetSnapshot: await this.breaker.snapshot(),
    };
  }

  async readOwnPostMetrics(args: { actorOpId: string; postId: string }): Promise<XOwnPostMetrics> {
    const cleanPostId = String(args.postId || "").trim();
    if (!/^[A-Za-z0-9_]{3,64}$/.test(cleanPostId)) {
      throw new Error("Invalid own postId for public_metrics read");
    }
    await this.breaker.assertCanSpend(this.budgetScope, this.breaker.costForOperation("own_post_read"));

    if (!this.isLiveExecutionEnabled()) {
      return {
        postId: cleanPostId,
        dryRun: true,
        createdAt: null,
        publicMetrics: {
          impressionCount: 0,
          likeCount: 0,
          replyCount: 0,
          repostCount: 0,
          quoteCount: 0,
          bookmarkCount: 0,
        },
        chargedCostUsd: 0,
      };
    }

    const res = await this.runWithVaultToken(args.actorOpId, "own_post_read", (accessToken) =>
      this.deps.transport.getOwnTweetMetrics({ accessToken, postId: cleanPostId }),
    );
    return {
      postId: res.value.id || cleanPostId,
      dryRun: false,
      createdAt: res.value.createdAt,
      publicMetrics: res.value.publicMetrics,
      chargedCostUsd: res.chargedUsd,
    };
  }
}
