import type { ChannelMode } from "../channels/ports.js";
import {
  ShortsPublishError,
  assertShortsPublishApproved,
  assertValidRequestedPlatforms,
  buildShortPublicationPackage,
  buildShortsCloudEvent,
} from "./domain.js";
import type {
  ShortsChannelModePort,
  ShortsOutboxPort,
  ShortsPublishIdempotencyPort,
  ShortsPublishPersistenceContext,
  ShortsPublisherPort,
} from "./ports.js";
import type {
  ShortsPlatform,
  ShortsPlatformPublishResult,
  ShortsPublishCommand,
  ShortsPublishResult,
} from "./types.js";

/**
 * Orchestrates idempotent 4-platform vertical Shorts publishing (`youtube_shorts`,
 * `instagram_reels`, `tiktok`, `x`) behind the human approval gate, dry-run channel mode,
 * and CloudEvents outbox emission.
 */
export class ShortsPublishingService {
  private sequence = 0;

  constructor(
    private readonly adapters: Record<ShortsPlatform, ShortsPublisherPort>,
    private readonly deps: {
      channelModes: ShortsChannelModePort;
      idempotency: ShortsPublishIdempotencyPort;
      outbox: ShortsOutboxPort;
      runInTransaction?: <T>(work: (ctx: ShortsPublishPersistenceContext) => Promise<T>) => Promise<T>;
      now?: () => Date;
    },
  ) {}

  async publish(command: ShortsPublishCommand): Promise<ShortsPublishResult> {
    const idempotencyKey = typeof command.idempotencyKey === "string" ? command.idempotencyKey.trim() : "";
    if (!idempotencyKey) {
      throw new ShortsPublishError(400, "invalid_short_package", "idempotencyKey is required");
    }

    const existing = await this.deps.idempotency.findByIdempotencyKey(idempotencyKey);
    if (existing) {
      return { ...existing, deduplicated: true };
    }

    const short = buildShortPublicationPackage(command.short);
    assertShortsPublishApproved(command.approval, short.shortId);
    const targetPlatforms = assertValidRequestedPlatforms(command.platforms);

    const plannedModes = new Map<ShortsPlatform, ChannelMode>();
    for (const platform of targetPlatforms) {
      const adapter = this.adapters[platform];
      if (!adapter) {
        throw new ShortsPublishError(500, "missing_publisher_adapter", `Missing publisher adapter for '${platform}'`);
      }
      const channelMode = await this.deps.channelModes.getChannelMode(adapter.channel);
      if (command.requestedMode === "live" && channelMode !== "live") {
        throw new ShortsPublishError(
          403,
          "channel_live_disabled",
          `Channel '${adapter.channel}' is in dry-run mode; live publishing is disabled until enabled by owner`,
        );
      }
      const effectiveMode: ChannelMode =
        command.forceDryRun === true || command.requestedMode !== "live" ? "dry-run" : channelMode;
      plannedModes.set(platform, effectiveMode);
    }

    const results: ShortsPlatformPublishResult[] = [];
    for (const platform of targetPlatforms) {
      const adapter = this.adapters[platform];
      const mode = plannedModes.get(platform) ?? "dry-run";
      const res = await adapter.publish({
        command,
        short,
        hashtags: short.platformHashtags[platform],
        mode,
      });
      results.push(res);
    }

    const dryRun = results.every((r) => r.dryRun);
    this.sequence += 1;
    const now = this.deps.now ? this.deps.now() : new Date();
    const outboxEvent = buildShortsCloudEvent({
      idempotencyKey,
      short,
      dryRun,
      results,
      offset: this.sequence,
      now,
    });
    const receipt: ShortsPublishResult = {
      shortId: short.shortId,
      dryRun,
      deduplicated: false,
      results,
      outboxEvent,
    };

    const persist = async (ctx?: ShortsPublishPersistenceContext): Promise<void> => {
      await this.deps.outbox.enqueue(outboxEvent, ctx);
      await this.deps.idempotency.save(idempotencyKey, receipt, ctx);
    };

    if (this.deps.runInTransaction) {
      await this.deps.runInTransaction((ctx) => persist(ctx));
    } else {
      await persist();
    }
    return receipt;
  }
}
