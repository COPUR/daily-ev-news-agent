import crypto from "node:crypto";
import { env } from "../../config/env.js";
import {
  CHERRY_PICK_DEFAULT_SUBDOMAIN_WEIGHT,
  CHERRY_PICK_FORMULA_DOC,
  CHERRY_PICK_THREAD_LIMITS,
  CHERRY_PICK_WEIGHTS,
  type CherryPickCandidateInput,
  type CherryPickOutboxEvent,
  type CherryPickOutboxEventType,
  type CherryPickScoredItem,
  type NewsletterEditionArtifact,
  type XThreadDraft,
  type XThreadPostDraft,
} from "./types.js";

export class CherryPickThreadError extends Error {}
export class CherryPickThreadGateError extends CherryPickThreadError {}

function assertFiniteRange(value: number, label: string, min: number, max: number): number {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new CherryPickThreadError(`${label} must be a finite number in [${min}, ${max}].`);
  }
  return value;
}

function cleanSingleLine(value: unknown, label: string, required = true): string {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
  if (required && !normalized) {
    throw new CherryPickThreadError(`${label} must be non-empty.`);
  }
  return normalized;
}

function truncateWithEllipsis(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  if (maxLength <= 3) return text.slice(0, maxLength);
  return `${text.slice(0, maxLength - 3).trimEnd()}...`;
}

/**
 * Computes the documented engagement score for cherry-picking DEN newsletter stories.
 */
export function computeCherryPickEngagementScore(input: {
  trendVelocity: number;
  subdomainWeight: number;
  sourceQuality: number;
}): number {
  const trendVelocity = assertFiniteRange(input.trendVelocity, "trendVelocity", 0, 100);
  const subdomainWeight = assertFiniteRange(input.subdomainWeight, "subdomainWeight", 0, 10);
  const sourceQuality = assertFiniteRange(input.sourceQuality, "sourceQuality", 0, 10);

  const score =
    trendVelocity * CHERRY_PICK_WEIGHTS.trendVelocity +
    subdomainWeight * CHERRY_PICK_WEIGHTS.subdomainWeight +
    sourceQuality * CHERRY_PICK_WEIGHTS.sourceQuality;

  return Number(score.toFixed(6));
}

/**
 * Resolves and validates X character limit from environment configuration.
 */
export function resolveCherryPickMaxCharsFromEnv(
  source: Record<string, string | undefined> = process.env,
): number {
  const candidateRaw =
    source.X_PREMIUM_POST_MAX_CHARACTERS ??
    source.X_POST_MAX_CHARS ??
    source.DAILY_POST_MAX_CHARACTERS;
  if (candidateRaw === undefined) {
    return env.X_PREMIUM_POST_MAX_CHARACTERS;
  }
  const parsed = Number(candidateRaw);
  if (
    !Number.isInteger(parsed) ||
    parsed < CHERRY_PICK_THREAD_LIMITS.minPostChars ||
    parsed > CHERRY_PICK_THREAD_LIMITS.maxPostChars
  ) {
    throw new CherryPickThreadError(
      `X character limit must be an integer between ${CHERRY_PICK_THREAD_LIMITS.minPostChars} and ${CHERRY_PICK_THREAD_LIMITS.maxPostChars}.`,
    );
  }
  return parsed;
}

/**
 * Returns the explicit operator confirmation phrase required to clear the DEN-62 publish gate.
 */
export function cherryPickApprovalConfirmationPhrase(runId: string): string {
  return `CONFIRM-DEN-62-X-THREAD-${cleanSingleLine(runId, "runId")}`;
}

/**
 * Ranks and selects top candidates up to a bounded item cap.
 */
export function rankAndPickCandidates(
  candidates: CherryPickCandidateInput[],
  subdomainWeights: Record<string, number> = {},
  requestedMaxItems: number = CHERRY_PICK_THREAD_LIMITS.defaultMaxItems,
): CherryPickScoredItem[] {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new CherryPickThreadError("candidates must contain at least 1 story.");
  }
  if (candidates.length > CHERRY_PICK_THREAD_LIMITS.maxCandidateItems) {
    throw new CherryPickThreadError(
      `candidates exceeds maxCandidateItems (${CHERRY_PICK_THREAD_LIMITS.maxCandidateItems}).`,
    );
  }
  const maxItems = assertFiniteRange(
    requestedMaxItems,
    "maxItems",
    1,
    CHERRY_PICK_THREAD_LIMITS.maxThreadItems,
  );
  if (!Number.isInteger(maxItems)) {
    throw new CherryPickThreadError("maxItems must be an integer.");
  }

  const seenIds = new Set<string>();
  const scored = candidates.map((item) => {
    const articleId = cleanSingleLine(item.articleId, "articleId");
    if (seenIds.has(articleId)) {
      throw new CherryPickThreadError(`Duplicate articleId in candidates: ${articleId}.`);
    }
    seenIds.add(articleId);

    const subdomain = cleanSingleLine(item.subdomain ?? "general", "subdomain");
    const weight = Object.prototype.hasOwnProperty.call(subdomainWeights, subdomain)
      ? subdomainWeights[subdomain]
      : CHERRY_PICK_DEFAULT_SUBDOMAIN_WEIGHT;
    const subdomainWeight = assertFiniteRange(weight, `subdomainWeights[${subdomain}]`, 0, 10);
    const engagementScore = computeCherryPickEngagementScore({
      trendVelocity: item.trendVelocity,
      subdomainWeight,
      sourceQuality: item.sourceQuality,
    });

    return {
      rank: 0,
      articleId,
      title: cleanSingleLine(item.title, "title"),
      summary: cleanSingleLine(item.summary, "summary"),
      sourceName: cleanSingleLine(item.sourceName, "sourceName"),
      sourceUrl: cleanSingleLine(item.sourceUrl, "sourceUrl"),
      subdomain,
      trendVelocity: item.trendVelocity,
      subdomainWeight,
      sourceQuality: item.sourceQuality,
      engagementScore,
      hashtags: (item.hashtags ?? [])
        .map((tag) => cleanSingleLine(tag, "hashtag", false))
        .filter(Boolean)
        .slice(0, 2),
    };
  });

  scored.sort(
    (a, b) => b.engagementScore - a.engagementScore || a.articleId.localeCompare(b.articleId),
  );

  return scored.slice(0, maxItems).map((entry, idx) => ({
    ...entry,
    rank: idx + 1,
  }));
}

export function buildNewsletterArtifact(
  editionDate: string,
  pickedItems: CherryPickScoredItem[],
): NewsletterEditionArtifact {
  return {
    editionDate: cleanSingleLine(editionDate, "editionDate"),
    formula: CHERRY_PICK_FORMULA_DOC,
    items: pickedItems.map((item, idx) => ({
      position: idx + 1,
      articleId: item.articleId,
      title: item.title,
      summary: item.summary,
      sourceName: item.sourceName,
      sourceUrl: item.sourceUrl,
      subdomain: item.subdomain,
      engagementScore: item.engagementScore,
    })),
  };
}

function composeBoundedItemPostText(
  item: CherryPickScoredItem,
  totalItems: number,
  maxChars: number,
): string {
  const attributionFooter = `via ${item.sourceName} | ${item.sourceUrl}`;
  const prefix = `${item.rank}/${totalItems} `;
  const fixedLength = prefix.length + attributionFooter.length + 2; // "\n\n" before footer
  if (fixedLength > maxChars) {
    return truncateWithEllipsis(`${prefix}${attributionFooter}`, maxChars);
  }
  const availableBodyChars = maxChars - fixedLength;
  const fullBody = `${item.title} — ${item.summary}`;
  const body = truncateWithEllipsis(fullBody, availableBodyChars);
  return `${prefix}${body}\n\n${attributionFooter}`;
}

/**
 * Composes one thread per newsletter with a root intro post and one attributed reply post per item.
 */
export function composeNewsletterXThread(
  editionDate: string,
  pickedItems: CherryPickScoredItem[],
  maxCharsPerPost: number,
): XThreadDraft {
  const boundedMax = assertFiniteRange(
    maxCharsPerPost,
    "maxCharsPerPost",
    CHERRY_PICK_THREAD_LIMITS.minPostChars,
    CHERRY_PICK_THREAD_LIMITS.maxPostChars,
  );
  if (!Number.isInteger(boundedMax)) {
    throw new CherryPickThreadError("maxCharsPerPost must be an integer.");
  }

  const normalizedDate = cleanSingleLine(editionDate, "editionDate");
  const rootHeadline = truncateWithEllipsis(
    `Daily EV News (${normalizedDate}) — Top ${pickedItems.length} stories ranked by engagement score: ${pickedItems.map((i) => i.title).join(" • ")}`,
    boundedMax,
  );

  const posts: XThreadPostDraft[] = [
    {
      index: 0,
      postType: "root",
      articleId: null,
      inReplyToPostIndex: null,
      sourceName: null,
      sourceUrl: null,
      text: rootHeadline,
      charCount: rootHeadline.length,
    },
  ];

  pickedItems.forEach((item, idx) => {
    const text = composeBoundedItemPostText(item, pickedItems.length, boundedMax);
    posts.push({
      index: idx + 1,
      postType: "item",
      articleId: item.articleId,
      inReplyToPostIndex: idx,
      sourceName: item.sourceName,
      sourceUrl: item.sourceUrl,
      text,
      charCount: text.length,
    });
  });

  return {
    editionDate: normalizedDate,
    maxCharsPerPost: boundedMax,
    posts,
  };
}

/**
 * Builds a CloudEvents 1.0 outbox event with a UUIDv4 identifier (safe across process restarts).
 */
export function buildCherryPickOutboxEvent(
  type: CherryPickOutboxEventType,
  subject: string,
  data: Record<string, unknown>,
  now: Date,
): CherryPickOutboxEvent {
  return {
    specversion: "1.0",
    id: crypto.randomUUID(),
    source: "/den/services/cherry-pick-thread",
    type,
    subject,
    time: now.toISOString(),
    datacontenttype: "application/json",
    data,
  };
}
