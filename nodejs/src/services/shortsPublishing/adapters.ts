import {
  SHORTS_PLATFORMS,
  SHORTS_PLATFORM_CHANNEL,
  SHORTS_PLATFORM_OFFICIAL_API,
  type CloudEventsOutboxRecord,
  type ShortsPlatform,
  type ShortsPublishResult,
} from "./types.js";
import type {
  ShortsOutboxPort,
  ShortsPublishIdempotencyPort,
  ShortsPublisherPort,
} from "./ports.js";

/** Creates a local dry-run publisher adapter for one official social video platform. */
export function createDryRunShortsPublisherAdapter(platform: ShortsPlatform): ShortsPublisherPort {
  const channel = SHORTS_PLATFORM_CHANNEL[platform];
  const officialApi = SHORTS_PLATFORM_OFFICIAL_API[platform];

  return {
    platform,
    channel,
    officialApi,
    async publish({ short, hashtags }) {
      const captionBody = short.captions.map((cue) => cue.text).join(" ").trim();
      const captionText = `${short.hook}\n${captionBody}\n${hashtags.join(" ")}`.trim();
      return {
        platform,
        channel,
        officialApi,
        mode: "dry-run",
        dryRun: true,
        status: "dry_run_recorded",
        externalPostId: `dryrun_${platform}_${short.shortId}`,
        appliedHashtags: hashtags,
        captionText,
      };
    },
  };
}

/** Builds the 4-platform adapter map (`youtube_shorts`, `instagram_reels`, `tiktok`, `x`), dry-run by default. */
export function createDefaultShortsAdapters(
  overrides: Partial<Record<ShortsPlatform, ShortsPublisherPort>> = {},
): Record<ShortsPlatform, ShortsPublisherPort> {
  return Object.fromEntries(
    SHORTS_PLATFORMS.map((platform) => [
      platform,
      overrides[platform] ?? createDryRunShortsPublisherAdapter(platform),
    ]),
  ) as Record<ShortsPlatform, ShortsPublisherPort>;
}

/** Deterministic in-memory idempotency store for Shorts publish commands. */
export class InMemoryShortsIdempotencyStore implements ShortsPublishIdempotencyPort {
  private readonly store = new Map<string, ShortsPublishResult>();

  async findByIdempotencyKey(key: string): Promise<ShortsPublishResult | null> {
    return this.store.get(key) ?? null;
  }

  async save(key: string, result: ShortsPublishResult): Promise<void> {
    this.store.set(key, result);
  }
}

/** In-memory CloudEvents outbox collector for unit/acceptance verification without live MongoDB. */
export class InMemoryShortsOutbox implements ShortsOutboxPort {
  private readonly events: CloudEventsOutboxRecord[] = [];

  async enqueue(event: CloudEventsOutboxRecord): Promise<void> {
    this.events.push(event);
  }

  list(): CloudEventsOutboxRecord[] {
    return [...this.events];
  }
}
