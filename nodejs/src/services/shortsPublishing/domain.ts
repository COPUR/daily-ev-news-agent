import { createHash } from "node:crypto";
import path from "node:path";
import { createCanonicalEventEnvelope } from "../eventing/envelope.js";
import type { MediaPipelineRun } from "../mediaPipeline/types.js";
import { containsPublishingSecret } from "../newsPublishing/guardrails.js";
import {
  SHORTS_MAX_DURATION_SECONDS,
  SHORTS_MAX_HOOK_CHARS,
  SHORTS_PLATFORMS,
  type CloudEventsOutboxRecord,
  type ShortCaptionCue,
  type ShortPackageInput,
  type ShortsPlatform,
  type ShortsPlatformPublishResult,
  type ShortsPublishApproval,
  type ValidatedShortPackage,
} from "./types.js";

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE_RE = /(?:\+?\d[\s().-]*){9,}/;
const HASHTAG_TOKEN_RE = /^#[\p{L}\p{N}_]{2,40}$/u;

export type ShortsPublishErrorCode =
  | "invalid_short_package"
  | "invalid_short_duration"
  | "invalid_aspect_ratio"
  | "invalid_hashtags"
  | "dlp_violation"
  | "human_approval_required"
  | "channel_live_disabled"
  | "missing_publisher_adapter";

export class ShortsPublishError extends Error {
  readonly statusCode: number;
  readonly code: ShortsPublishErrorCode;

  constructor(statusCode: number, code: ShortsPublishErrorCode, message: string) {
    super(message);
    this.name = "ShortsPublishError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function shortsApprovalConfirmationPhrase(shortId: string): string {
  return `APPROVE_SHORTS|${String(shortId || "").trim()}`;
}

function assertSafeText(value: string, label: string): string {
  const clean = value.trim();
  if (!clean) {
    throw new ShortsPublishError(400, "invalid_short_package", `${label} must be a non-empty string`);
  }
  if (containsPublishingSecret(clean)) {
    throw new ShortsPublishError(400, "dlp_violation", `${label} contains secret-like data rejected by DLP`);
  }
  if (EMAIL_RE.test(clean) || PHONE_RE.test(clean)) {
    throw new ShortsPublishError(400, "dlp_violation", `${label} contains prohibited PII rejected by DLP`);
  }
  return clean;
}

function assertSafeRelativeMediaPath(rawPath: string): string {
  const clean = String(rawPath || "").trim();
  if (!clean || /[\r\n\0]/.test(clean) || clean.startsWith("/") || clean.includes("\\") || clean.includes(":")) {
    throw new ShortsPublishError(400, "invalid_short_package", "short mediaPath must be a safe relative file path");
  }
  const normalized = path.posix.normalize(clean);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new ShortsPublishError(400, "invalid_short_package", "short mediaPath must not traverse outside workspace");
  }
  return normalized;
}

function assertSafeSourceUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new ShortsPublishError(400, "invalid_short_package", "short sourceUrl must be a valid https URL");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new ShortsPublishError(400, "invalid_short_package", "short sourceUrl must be an https URL without credentials");
  }
  return parsed.toString();
}

function normalizeHashtags(rawTags: readonly string[]): string[] {
  if (!Array.isArray(rawTags) || rawTags.length === 0) {
    throw new ShortsPublishError(400, "invalid_hashtags", "short requires at least 1 hashtag");
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const tag of rawTags) {
    const clean = assertSafeText(String(tag || ""), "hashtag");
    const prefixed = clean.startsWith("#") ? clean : `#${clean}`;
    if (!HASHTAG_TOKEN_RE.test(prefixed)) {
      throw new ShortsPublishError(400, "invalid_hashtags", `Invalid hashtag token '${prefixed}'`);
    }
    const key = prefixed.toLocaleLowerCase("tr-TR");
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(prefixed);
    }
  }
  if (unique.length > 5) {
    throw new ShortsPublishError(400, "invalid_hashtags", "short allows at most 5 hashtags");
  }
  return unique;
}

/** Validates vertical 9:16 format, <= 180s cap, hook, captions, per-platform hashtags, and DLP cleanliness. */
export function buildShortPublicationPackage(input: ShortPackageInput): ValidatedShortPackage {
  const shortId = assertSafeText(String(input.shortId || ""), "shortId");
  const articleId = assertSafeText(String(input.articleId || ""), "articleId");
  const sourceUrl = assertSafeSourceUrl(input.sourceUrl);
  const mediaPath = assertSafeRelativeMediaPath(input.mediaPath);

  if (input.aspectRatio !== "9:16" || !Number.isFinite(input.width) || !Number.isFinite(input.height) || input.width <= 0 || input.width >= input.height) {
    throw new ShortsPublishError(400, "invalid_aspect_ratio", "Vertical Shorts require aspectRatio='9:16' and width < height");
  }
  if (!Number.isFinite(input.durationSeconds) || input.durationSeconds <= 0 || input.durationSeconds > SHORTS_MAX_DURATION_SECONDS) {
    throw new ShortsPublishError(
      400,
      "invalid_short_duration",
      `Vertical Shorts duration must be between 1 and ${SHORTS_MAX_DURATION_SECONDS} seconds`,
    );
  }

  const hook = assertSafeText(input.hook, "hook");
  if ([...hook].length > SHORTS_MAX_HOOK_CHARS) {
    throw new ShortsPublishError(400, "invalid_short_package", `hook exceeds ${SHORTS_MAX_HOOK_CHARS} character limit`);
  }

  if (!Array.isArray(input.captions) || input.captions.length === 0) {
    throw new ShortsPublishError(400, "invalid_short_package", "short requires at least 1 timed caption cue");
  }
  const captions: ShortCaptionCue[] = input.captions.map((cue, idx) => {
    if (
      !cue
      || !Number.isFinite(cue.startS)
      || !Number.isFinite(cue.endS)
      || cue.startS < 0
      || cue.endS <= cue.startS
      || cue.endS > input.durationSeconds + 0.001
    ) {
      throw new ShortsPublishError(400, "invalid_short_package", `caption[${idx}] timing invalid for short duration`);
    }
    return {
      startS: cue.startS,
      endS: cue.endS,
      text: assertSafeText(cue.text, `caption[${idx}]`),
    };
  });

  const hashtags = normalizeHashtags(input.hashtags);
  const platformHashtags: Record<ShortsPlatform, string[]> = {
    youtube_shorts: hashtags.slice(0, 5),
    instagram_reels: hashtags.slice(0, 5),
    tiktok: hashtags.slice(0, 5),
    // Matches existing X text hashtag policy (<= 2 hashtags).
    x: hashtags.slice(0, 2),
  };

  return {
    shortId,
    sourceRunId: input.sourceRunId ? assertSafeText(input.sourceRunId, "sourceRunId") : null,
    articleId,
    sourceUrl,
    mediaPath,
    aspectRatio: "9:16",
    width: input.width,
    height: input.height,
    durationSeconds: input.durationSeconds,
    hook,
    captions,
    hashtags,
    platformHashtags,
  };
}

/** Fail-closed DEN-62 human approval check before invoking any outbound publisher adapter. */
export function assertShortsPublishApproved(
  approval: ShortsPublishApproval | undefined,
  shortId: string,
): void {
  if (!approval || approval.status !== "approved") {
    throw new ShortsPublishError(403, "human_approval_required", "Explicit human approval required before Shorts dispatch");
  }
  const approver = typeof approval.approvedBy === "string" ? approval.approvedBy.trim() : "";
  const approvedAt = typeof approval.approvedAt === "string" ? approval.approvedAt.trim() : "";
  if (!approver || !approvedAt || Number.isNaN(Date.parse(approvedAt))) {
    throw new ShortsPublishError(403, "human_approval_required", "Human approval requires valid approvedBy and approvedAt");
  }
  if (approval.confirmationPhrase !== shortsApprovalConfirmationPhrase(shortId)) {
    throw new ShortsPublishError(403, "human_approval_required", "Human approval confirmationPhrase mismatch");
  }
}

/** Builds a CloudEvents 1.0 outbox record for `den.shorts.dispatched.v1`. */
export function buildShortsCloudEvent(args: {
  idempotencyKey: string;
  short: ValidatedShortPackage;
  dryRun: boolean;
  results: ShortsPlatformPublishResult[];
  offset: number;
  now: Date;
}): CloudEventsOutboxRecord {
  const occurredAt = args.now.toISOString();
  const eventId = `shrt_${createHash("sha256")
    .update(`den.shorts.dispatched.v1:${args.idempotencyKey}`)
    .digest("hex")
    .slice(0, 24)}`;
  const envelope = createCanonicalEventEnvelope({
    topic: "den.shorts.dispatched.v1",
    key: args.short.shortId,
    aggregateId: args.short.shortId,
    correlationId: args.short.sourceRunId ?? args.short.shortId,
    idempotencyKey: args.idempotencyKey,
    eventId,
    eventIdPrefix: "shrt_",
    schemaVersion: 1,
    aggregateVersion: null,
    offset: args.offset,
    occurredAt,
    payload: {
      shortId: args.short.shortId,
      articleId: args.short.articleId,
      sourceRunId: args.short.sourceRunId,
      dryRun: args.dryRun,
      platforms: args.results.map((r) => r.platform),
      results: args.results.map((r) => ({
        platform: r.platform,
        mode: r.mode,
        status: r.status,
        externalPostId: r.externalPostId,
      })),
    },
  });
  return {
    ...envelope,
    headers: {
      ce_specversion: "1.0",
      ce_id: envelope.eventId,
      ce_source: "daily-ev-news-agent/shorts-publishing",
      ce_type: "den.shorts.dispatched.v1",
      ce_subject: args.short.shortId,
      ce_time: occurredAt,
      ce_datacontenttype: "application/json",
    },
  };
}

/** Bridges a completed `MediaPipelineRun` (`render_9x16`) into a `ShortPackageInput` for 4-platform dispatch. */
export function buildShortPackageFromMediaRun(
  run: MediaPipelineRun,
  metadata: {
    articleId: string;
    sourceUrl: string;
    hook: string;
    hashtags: string[];
  },
): ShortPackageInput {
  const renderStage = run.stages.find((s) => s.name === "render_9x16");
  const audioQaStage = run.stages.find((s) => s.name === "audio_qa");
  const scriptStage = run.stages.find((s) => s.name === "script_dialogue");
  const renditions = Array.isArray(renderStage?.output?.renditions)
    ? (renderStage?.output?.renditions as Array<Record<string, unknown>>)
    : [];
  const primary =
    renditions.find((r) => r.profile === "shorts_9x16" || r.name === "shorts_9x16") ?? renditions[0];
  const width = typeof primary?.width === "number" ? primary.width : 1080;
  const height = typeof primary?.height === "number" ? primary.height : 1920;
  const timelineFit = (audioQaStage?.output?.timeline_fit ?? null) as Record<string, unknown> | null;
  const timelineDuration =
    typeof timelineFit?.totalDurationS === "number" &&
    Number.isFinite(timelineFit.totalDurationS) &&
    timelineFit.totalDurationS > 0
      ? timelineFit.totalDurationS
      : null;
  const durationSeconds =
    timelineDuration ?? (typeof primary?.durationS === "number" ? primary.durationS : 30);
  const mediaPath =
    (typeof renderStage?.output?.output_path === "string" ? renderStage.output.output_path : run.outputPath) || "";
  const scriptText =
    typeof scriptStage?.output?.script_text === "string" && scriptStage.output.script_text.trim()
      ? scriptStage.output.script_text.trim()
      : "";
  const rawTurns = Array.isArray(scriptStage?.output?.turns)
    ? (scriptStage.output.turns as Array<Record<string, unknown>>)
    : [];

  let captions: ShortCaptionCue[] = [];
  if (scriptText) {
    captions = [{ startS: 0, endS: Math.min(durationSeconds, 10), text: scriptText }];
  } else if (rawTurns.length > 0) {
    let cursor = 0;
    const validTurns = rawTurns.filter((t) => typeof t?.text === "string" && t.text.trim().length > 0);
    const defaultSlice = validTurns.length > 0 ? Math.max(1, durationSeconds / validTurns.length) : 0;
    for (const turn of validTurns) {
      const turnDuration =
        typeof turn.durationS === "number" && Number.isFinite(turn.durationS) && turn.durationS > 0
          ? turn.durationS
          : defaultSlice;
      const startS = Number(cursor.toFixed(3));
      const endS = Number((cursor + turnDuration).toFixed(3));
      captions.push({ startS, endS, text: String(turn.text).trim() });
      cursor = endS;
    }
  }
  if (captions.length === 0) {
    captions = [{ startS: 0, endS: Math.min(durationSeconds, 10), text: metadata.hook }];
  }

  return {
    shortId: `short-${run.id}`,
    sourceRunId: run.id,
    articleId: metadata.articleId,
    sourceUrl: metadata.sourceUrl,
    mediaPath,
    aspectRatio: "9:16",
    width,
    height,
    durationSeconds,
    hook: metadata.hook,
    captions,
    hashtags: metadata.hashtags,
  };
}

export function assertValidRequestedPlatforms(platforms?: ShortsPlatform[]): ShortsPlatform[] {
  const chosen = Array.isArray(platforms) && platforms.length > 0 ? platforms : [...SHORTS_PLATFORMS];
  const valid = new Set<string>(SHORTS_PLATFORMS);
  for (const p of chosen) {
    if (!valid.has(p)) {
      throw new ShortsPublishError(400, "invalid_short_package", `Unsupported Shorts platform '${String(p)}'`);
    }
  }
  return [...new Set(chosen)];
}
