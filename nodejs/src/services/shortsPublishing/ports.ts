import type { ChannelMode, ChannelPlatform } from "../channels/ports.js";
import type {
  CloudEventsOutboxRecord,
  ShortsPlatform,
  ShortsPlatformPublishResult,
  ShortsPublishCommand,
  ShortsPublishResult,
  ValidatedShortPackage,
} from "./types.js";

export interface ShortsPublisherPort {
  readonly platform: ShortsPlatform;
  readonly channel: ChannelPlatform;
  readonly officialApi: string;
  publish(input: {
    command: ShortsPublishCommand;
    short: ValidatedShortPackage;
    hashtags: string[];
    mode: ChannelMode;
  }): Promise<ShortsPlatformPublishResult>;
}

export interface ShortsChannelModePort {
  getChannelMode(platform: ChannelPlatform): Promise<ChannelMode>;
}

export interface ShortsPublishPersistenceContext {
  session?: unknown;
}

export interface ShortsPublishIdempotencyPort {
  findByIdempotencyKey(key: string, ctx?: ShortsPublishPersistenceContext): Promise<ShortsPublishResult | null>;
  save(key: string, result: ShortsPublishResult, ctx?: ShortsPublishPersistenceContext): Promise<void>;
}

export interface ShortsOutboxPort {
  enqueue(event: CloudEventsOutboxRecord, ctx?: ShortsPublishPersistenceContext): Promise<void>;
}
