import { ArticleStatus } from "../../domain/persistence.js";
import type { ContentInvariantViolation } from "./types.js";

const STATUS_TRANSITIONS: Record<ArticleStatus, ReadonlySet<ArticleStatus>> = {
  [ArticleStatus.new]: new Set([ArticleStatus.new, ArticleStatus.duplicate, ArticleStatus.ignored, ArticleStatus.selected]),
  [ArticleStatus.duplicate]: new Set([ArticleStatus.new, ArticleStatus.duplicate, ArticleStatus.ignored, ArticleStatus.selected]),
  [ArticleStatus.selected]: new Set([ArticleStatus.new, ArticleStatus.duplicate, ArticleStatus.ignored, ArticleStatus.selected]),
  [ArticleStatus.ignored]: new Set([ArticleStatus.new, ArticleStatus.ignored]),
};

export class ContentInvariantError extends Error {
  public readonly code = "content_invariant_violation";

  constructor(
    message: string,
    public readonly violations: ContentInvariantViolation[],
  ) {
    super(message);
  }
}

function isNonEmptyText(value: unknown): boolean {
  return String(value ?? "").trim().length > 0;
}

function isObjectId(value: unknown): boolean {
  return /^[a-f\d]{24}$/i.test(String(value ?? ""));
}

export function allowedStatusTransitions(from: ArticleStatus): ReadonlySet<ArticleStatus> {
  return STATUS_TRANSITIONS[from];
}

export function validateArticleStatusTransition(args: {
  from: ArticleStatus;
  to: ArticleStatus;
  articleId?: string;
  reason?: string;
}): ContentInvariantViolation[] {
  const allowed = allowedStatusTransitions(args.from);
  if (allowed.has(args.to)) {
    return [];
  }
  return [
    {
      code: "invalid_article_status_transition",
      severity: "error",
      message: `Invalid article status transition: ${args.from} -> ${args.to}`,
      context: {
        articleId: args.articleId ?? null,
        reason: args.reason ?? null,
        from: args.from,
        to: args.to,
        allowedTo: [...allowed],
      },
    },
  ];
}

export function assertArticleStatusTransition(args: {
  from: ArticleStatus;
  to: ArticleStatus;
  articleId?: string;
  reason?: string;
}): void {
  const violations = validateArticleStatusTransition(args);
  if (!violations.length) return;
  const reason = args.reason ? ` (${args.reason})` : "";
  throw new ContentInvariantError(`Article status transition rejected${reason}: ${args.from} -> ${args.to}`, violations);
}

export function validateNormalizationRawItem(args: {
  rawItemId: string;
  sourceId: string;
  title: string;
  url: string;
  normalizedUrl: string;
  publishedAt: Date | null;
}): ContentInvariantViolation[] {
  const violations: ContentInvariantViolation[] = [];
  if (!isObjectId(args.rawItemId)) {
    violations.push({
      code: "raw_item_id_invalid",
      severity: "error",
      message: "Raw item id must be a valid MongoDB ObjectId.",
      context: { rawItemId: args.rawItemId, sourceId: args.sourceId },
    });
  }
  if (!isObjectId(args.sourceId)) {
    violations.push({
      code: "raw_item_source_invalid",
      severity: "error",
      message: "Raw item source id must be a valid MongoDB ObjectId.",
      context: { rawItemId: args.rawItemId, sourceId: args.sourceId },
    });
  }
  if (!isNonEmptyText(args.title)) {
    violations.push({
      code: "raw_item_title_missing",
      severity: "error",
      message: "Raw item title is required for normalization.",
      context: { rawItemId: args.rawItemId, sourceId: args.sourceId },
    });
  }
  if (!isNonEmptyText(args.url)) {
    violations.push({
      code: "raw_item_url_missing",
      severity: "error",
      message: "Raw item URL is required for normalization.",
      context: { rawItemId: args.rawItemId, sourceId: args.sourceId },
    });
  }
  if (!isNonEmptyText(args.normalizedUrl)) {
    violations.push({
      code: "raw_item_normalized_url_missing",
      severity: "error",
      message: "Raw item normalized URL is required for normalization.",
      context: { rawItemId: args.rawItemId, sourceId: args.sourceId },
    });
  }
  if (!args.publishedAt || Number.isNaN(args.publishedAt.getTime())) {
    violations.push({
      code: "raw_item_published_at_missing",
      severity: "error",
      message: "Raw item publishedAt is required for normalization.",
      context: { rawItemId: args.rawItemId, sourceId: args.sourceId },
    });
  }
  return violations;
}
