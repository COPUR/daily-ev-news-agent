import { ArticleStatus, Topic } from "@prisma/client";
import { env } from "../../config/env.js";
import { createCanonicalEventEnvelope } from "../eventing/envelope.js";
import { eventOutboxRepository } from "../eventing/outbox.js";
import type {
  ContentDedupRequestResult,
  ContentEnrichmentResult,
  ContentInvariantViolation,
  ContentNormalizationResult,
  ContentSignalSnapshot,
} from "./types.js";
import type {
  ContentDedupRunnerPort,
  ContentEnricherPort,
  ContentEnrichmentPersistencePort,
  ContentNormalizationPersistencePort,
  ContentStatusTransitionPersistencePort,
} from "./ports.js";
import { assertArticleStatusTransition, validateNormalizationRawItem } from "./invariants.js";

interface ParsedRecord {
  [key: string]: unknown;
}

function parseRecord(raw: unknown): ParsedRecord {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as ParsedRecord;
  }
  if (typeof raw !== "string" || !raw.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as ParsedRecord;
    }
  } catch {
    // Invalid payload is treated as empty by design.
  }
  return {};
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parseStringArray(parsed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => String(item ?? "").trim())
    .filter(Boolean);
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readRawSignalSnapshot(rawPayload: string | null | undefined): ContentSignalSnapshot | null {
  const payload = parseRecord(rawPayload);
  const signalRaw = payload.signal;
  if (!signalRaw || typeof signalRaw !== "object" || Array.isArray(signalRaw)) {
    return null;
  }
  const signal = signalRaw as ParsedRecord;
  const signalsJson = signal.signalsJson;
  return {
    signalScore: asFiniteNumber(signal.signalScore, 0),
    jargonScore: asFiniteNumber(signal.jargonScore, 0),
    trendPack: signal.trendPack == null ? null : String(signal.trendPack),
    is2026Trend: Boolean(signal.is2026Trend ?? false),
    accepted: Boolean(signal.accepted ?? true),
    skipReason: signal.skipReason == null ? null : String(signal.skipReason),
    minSignalScore: asFiniteNumber(signal.minSignalScore, 0),
    signalsJson:
      signalsJson && typeof signalsJson === "object" && !Array.isArray(signalsJson)
        ? (signalsJson as Record<string, unknown>)
        : null,
  };
}

function topicFromTags(tags: string[]): Topic {
  const set = new Set(tags.map((item) => item.toLowerCase()));
  if (["av", "autonomous", "self-driving", "otonom"].some((keyword) => set.has(keyword))) return Topic.AV;
  if (["vehicle software", "vehicle_software", "ota"].some((keyword) => set.has(keyword))) return Topic.VEHICLE_SOFTWARE;
  if (["bms", "battery management system", "batarya yönetim sistemi", "batarya yonetim sistemi"].some((keyword) => set.has(keyword))) return Topic.BMS;
  if (["battery", "batteries", "batarya"].some((keyword) => set.has(keyword))) return Topic.BATTERY;
  if (["sdv", "software-defined vehicle"].some((keyword) => set.has(keyword))) return Topic.SDV;
  if (["ev", "electric"].some((keyword) => set.has(keyword))) return Topic.EV;
  return Topic.OTHER;
}

function lowSignalFacts(signal: ContentSignalSnapshot): Record<string, unknown> {
  return {
    ingestion: {
      accepted: false,
      skip_reason: signal.skipReason,
      signal_score: signal.signalScore,
      min_signal_score: signal.minSignalScore,
      stage: "content_normalization",
    },
  };
}

const CONTENT_EVENT_CONTRACT_VERSION = 1;

function normalizeRunId(raw: unknown): string {
  const value = String(raw ?? "").trim();
  if (!value) {
    throw new Error("runId is required for dedup request.");
  }
  return value;
}

function normalizeDedupDays(raw: unknown): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 3;
  return Math.max(1, Math.min(Math.floor(parsed), 30));
}

function normalizeDedupTrigger(raw: unknown): "pipeline" | "api" | "manual" {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "pipeline") return "pipeline";
  if (value === "api") return "api";
  return "manual";
}

function sanitizeEventPrefixToken(raw: unknown): string {
  const normalized = String(raw || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  return normalized || "run";
}

export async function requestDedupRunFromContentApplication(args: {
  runId: string;
  days: number;
  trigger: "pipeline" | "api" | "manual";
  runner: ContentDedupRunnerPort;
  occurredAt?: string;
}): Promise<ContentDedupRequestResult> {
  const runId = normalizeRunId(args.runId);
  const days = normalizeDedupDays(args.days);
  const trigger = normalizeDedupTrigger(args.trigger);
  const occurredAt = String(args.occurredAt || "").trim() || new Date().toISOString();
  let requestedEventId: string | null = null;

  if (env.EVENT_OUTBOX_ENABLED) {
    const envelope = createCanonicalEventEnvelope<Record<string, unknown>, "dedup.run.requested">({
      topic: "dedup.run.requested",
      key: runId,
      payload: {
        contractVersion: CONTENT_EVENT_CONTRACT_VERSION,
        runId,
        days,
        trigger,
        requestedAt: occurredAt,
        requestedBy: "content.application",
      },
      offset: 1,
      aggregateId: runId,
      correlationId: runId,
      version: CONTENT_EVENT_CONTRACT_VERSION,
      occurredAt,
      eventIdPrefix: `content_${sanitizeEventPrefixToken(runId)}_evt_`,
    });
    requestedEventId = envelope.eventId;
    try {
      await eventOutboxRepository.enqueue(envelope, {
        source: "content.application",
      });
    } catch (error) {
      if (env.EVENT_OUTBOX_STRICT) {
        throw error;
      }
      requestedEventId = null;
    }
  }

  const dedupRun = await args.runner.runRecent(days, { trigger });
  return {
    duplicatesCount: Number(dedupRun.duplicatesCount || 0),
    requestedEventId,
    dedupRunId: String(dedupRun.runId || runId),
    dedupStatus: dedupRun.status === "failed" ? "failed" : "success",
  };
}

export async function runContentNormalizationApplication(args: {
  runId: string;
  persistence: ContentNormalizationPersistencePort;
  canonicalDomain: (url: string) => string | null;
}): Promise<ContentNormalizationResult> {
  const raws = await args.persistence.listRawItemsByRunId(args.runId);
  let created = 0;
  let accepted = 0;
  let rejected = 0;
  let skipped = 0;
  const invariantViolations: ContentInvariantViolation[] = [];
  const tagsCache = new Map<number, string[]>();

  for (const raw of raws) {
    const rawViolations = validateNormalizationRawItem({
      rawItemId: raw.id,
      sourceId: raw.sourceId,
      title: raw.title,
      url: raw.url,
      normalizedUrl: raw.normalizedUrl,
      publishedAt: raw.publishedAt,
    });
    if (rawViolations.some((item) => item.severity === "error")) {
      invariantViolations.push(...rawViolations);
      skipped += 1;
      continue;
    }

    if (!tagsCache.has(raw.sourceId)) {
      const source = await args.persistence.loadSource(raw.sourceId);
      tagsCache.set(raw.sourceId, source ? parseStringArray(source.tagsJson) : []);
    }
    const tags = tagsCache.get(raw.sourceId) || [];
    const signal = readRawSignalSnapshot(raw.rawPayload);
    const isLowSignal = Boolean(signal && !signal.accepted);
    const status = isLowSignal ? ArticleStatus.ignored : ArticleStatus.new;

    await args.persistence.createArticle({
      sourceId: raw.sourceId,
      rawItemId: raw.id,
      title: raw.title,
      url: raw.url,
      normalizedUrl: raw.normalizedUrl,
      canonicalDomain: args.canonicalDomain(raw.normalizedUrl) || null,
      publishedAt: raw.publishedAt,
      author: raw.author,
      summary: raw.summary,
      language: "en",
      tagsJson: JSON.stringify(tags),
      topic: topicFromTags(tags),
      status,
      signalsJson: signal?.signalsJson ? JSON.stringify(signal.signalsJson) : null,
      jargonScore: signal ? signal.jargonScore : null,
      trendPack: signal ? signal.trendPack : null,
      is2026Trend: signal ? signal.is2026Trend : false,
      extractedFactsJson: isLowSignal && signal ? JSON.stringify(lowSignalFacts(signal)) : null,
    });

    created += 1;
    if (isLowSignal) {
      rejected += 1;
    } else {
      accepted += 1;
    }
  }

  return {
    created,
    accepted,
    rejected,
    skipped,
    invariantViolations,
  };
}

export async function runContentEnrichmentApplication(args: {
  runId: string;
  limit: number;
  concurrency: number;
  persistence: ContentEnrichmentPersistencePort;
  enricher: ContentEnricherPort;
}): Promise<ContentEnrichmentResult> {
  const limit = Math.max(1, Math.min(args.limit, 2000));
  const concurrency = Math.max(1, Math.min(args.concurrency, 12));
  const articles = await args.persistence.listArticlesForEnrichment(args.runId, limit);
  if (!articles.length) {
    return { attempted: 0, enriched: 0, missingAfter: 0 };
  }

  let cursor = 0;
  let enriched = 0;
  const workers = Array.from({ length: Math.min(concurrency, articles.length) }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= articles.length) return;
      await args.enricher.enrichArticle(articles[idx].id);
      enriched += 1;
    }
  });
  await Promise.all(workers);

  const missingAfter = await args.persistence.countArticlesStillMissingFullText(args.runId);
  return {
    attempted: articles.length,
    enriched,
    missingAfter,
  };
}

export async function transitionArticleStatus(args: {
  articleId: number;
  toStatus: ArticleStatus;
  reason: string;
  persistence: ContentStatusTransitionPersistencePort;
  fromStatus?: ArticleStatus;
}): Promise<void> {
  const fromStatus = args.fromStatus ?? await args.persistence.loadArticleStatus(args.articleId);
  if (!fromStatus) {
    throw new Error(`Article not found for status transition (id=${args.articleId})`);
  }
  assertArticleStatusTransition({
    from: fromStatus,
    to: args.toStatus,
    articleId: args.articleId,
    reason: args.reason,
  });
  await args.persistence.persistArticleStatus(args.articleId, args.toStatus);
}
