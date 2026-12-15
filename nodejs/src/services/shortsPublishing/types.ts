import type { ChannelMode, ChannelPlatform } from "../channels/ports.js";
import type { CanonicalEventEnvelope } from "../eventing/envelope.js";

export const SHORTS_PLATFORMS = ["youtube_shorts", "instagram_reels", "tiktok", "x"] as const;
export type ShortsPlatform = (typeof SHORTS_PLATFORMS)[number];

export const SHORTS_MAX_DURATION_SECONDS = 180;
export const SHORTS_MAX_HOOK_CHARS = 140;

export const SHORTS_PLATFORM_CHANNEL: Record<ShortsPlatform, ChannelPlatform> = {
  youtube_shorts: "youtube",
  instagram_reels: "instagram",
  tiktok: "tiktok",
  x: "x",
};

export const SHORTS_PLATFORM_OFFICIAL_API: Record<ShortsPlatform, string> = {
  youtube_shorts: "YouTube Data API v3",
  instagram_reels: "Instagram Graph API",
  tiktok: "TikTok Content Posting API",
  x: "X API v2",
};

export interface ShortCaptionCue {
  startS: number;
  endS: number;
  text: string;
}

export interface ShortPackageInput {
  shortId: string;
  sourceRunId?: string;
  articleId: string;
  sourceUrl: string;
  mediaPath: string;
  aspectRatio: "9:16";
  width: number;
  height: number;
  durationSeconds: number;
  hook: string;
  captions: ShortCaptionCue[];
  hashtags: string[];
}

export interface ValidatedShortPackage {
  shortId: string;
  sourceRunId: string | null;
  articleId: string;
  sourceUrl: string;
  mediaPath: string;
  aspectRatio: "9:16";
  width: number;
  height: number;
  durationSeconds: number;
  hook: string;
  captions: ShortCaptionCue[];
  hashtags: string[];
  platformHashtags: Record<ShortsPlatform, string[]>;
}

export interface ShortsPublishApproval {
  status: "pending_approval" | "approved" | "rejected";
  approvedBy: string | null;
  approvedAt: string | null;
  confirmationPhrase: string | null;
}

export interface ShortsPublishCommand {
  idempotencyKey: string;
  short: ShortPackageInput;
  platforms?: ShortsPlatform[];
  requestedMode?: ChannelMode;
  forceDryRun?: boolean;
  approval: ShortsPublishApproval;
}

export interface ShortsPlatformPublishResult {
  platform: ShortsPlatform;
  channel: ChannelPlatform;
  officialApi: string;
  mode: ChannelMode;
  dryRun: boolean;
  status: "dry_run_recorded" | "published";
  externalPostId: string;
  appliedHashtags: string[];
  captionText: string;
}

export interface CloudEventsHeaders {
  ce_specversion: "1.0";
  ce_id: string;
  ce_source: "daily-ev-news-agent/shorts-publishing";
  ce_type: "den.shorts.dispatched.v1";
  ce_subject: string;
  ce_time: string;
  ce_datacontenttype: "application/json";
}

export interface ShortsDispatchedEventPayload {
  shortId: string;
  articleId: string;
  sourceRunId: string | null;
  dryRun: boolean;
  platforms: ShortsPlatform[];
  results: Array<{
    platform: ShortsPlatform;
    mode: ChannelMode;
    status: string;
    externalPostId: string;
  }>;
}

export type CloudEventsOutboxRecord = CanonicalEventEnvelope<
  ShortsDispatchedEventPayload,
  "den.shorts.dispatched.v1"
> & {
  headers: CloudEventsHeaders;
};

export interface ShortsPublishResult {
  shortId: string;
  dryRun: boolean;
  deduplicated: boolean;
  results: ShortsPlatformPublishResult[];
  outboxEvent: CloudEventsOutboxRecord;
}
