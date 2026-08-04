import crypto from "node:crypto";
import { XPublishError } from "../xPublisher.js";
import type { NewsPublishingRepositoryPort, PostedNewsRecord, XPostRewriteAgentPort, XPublisherPort } from "./ports.js";
import { containsPublishingSecret } from "./guardrails.js";

export class NewsPublishingError extends Error {}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function newsPublicationDedupeKey(args: { documentId: string; collectionId: string; articleId: number }): string {
  return sha256([args.documentId, args.collectionId, String(args.articleId)].join("|"));
}

function assertSafePost(text: string, sourceUrl: string): void {
  if (!text.trim() || [...text].length > 280) throw new NewsPublishingError("X post failed final length validation");
  if (!text.includes(sourceUrl)) throw new NewsPublishingError("X post failed final source-link validation");
  if (containsPublishingSecret(text)) throw new NewsPublishingError("X post failed final DLP validation");
}

export class NewsPublishingService {
  constructor(
    private readonly repository: NewsPublishingRepositoryPort,
    private readonly agent: XPostRewriteAgentPort,
    private readonly publisher: XPublisherPort,
  ) {}

  async publishApprovedNews(args: {
    documentId: string;
    collectionId: string;
    articleId: number;
    language: string;
  }): Promise<{ item: PostedNewsRecord; alreadyPosted: boolean }> {
    if (!Number.isInteger(args.articleId) || args.articleId <= 0) {
      throw new NewsPublishingError("articleId must be a positive integer");
    }
    const context = await this.repository.getApprovedContext(args);
    const dedupeKey = newsPublicationDedupeKey(args);
    let item = await this.repository.findByDedupeKey(dedupeKey);

    if (item?.status === "posted") return { item, alreadyPosted: true };
    if (item?.status === "posting") {
      throw new NewsPublishingError("This approved news item already has a publication in progress");
    }
    if (item?.status === "uncertain") {
      throw new NewsPublishingError("X delivery is uncertain; reconcile the X account before retrying");
    }

    if (item?.status === "failed") {
      item = await this.repository.reactivateFailed(item.id);
    } else {
      const rewrite = await this.agent.rewrite(context);
      assertSafePost(rewrite.text, context.url);
      const reservation = await this.repository.reserve({
        dedupeKey,
        context,
        rewrite,
        contentHash: sha256(rewrite.text),
      });
      item = reservation.record;
      if (!reservation.created) {
        if (item.status === "posted") return { item, alreadyPosted: true };
        throw new NewsPublishingError(
          item.status === "uncertain"
            ? "X delivery is uncertain; reconcile the X account before retrying"
            : "This approved news item already has a publication in progress",
        );
      }
    }

    assertSafePost(item.rewrittenText, context.url);
    try {
      const posted = await this.publisher.post(item.rewrittenText);
      return { item: await this.repository.markPosted(item.id, posted), alreadyPosted: false };
    } catch (error) {
      const status = error instanceof XPublishError && error.outcome === "failed" ? "failed" : "uncertain";
      await this.repository.markFailed(item.id, status, error instanceof Error ? error.message : String(error));
      throw new NewsPublishingError(
        status === "uncertain"
          ? "X delivery outcome is uncertain; automatic retry is blocked"
          : (error instanceof Error ? error.message : "X publication failed"),
      );
    }
  }

  async listPostedNews(args: {
    documentId?: string;
    collectionId?: string;
    status?: string;
    limit?: number;
    offset?: number;
  }) {
    return this.repository.list({
      documentId: args.documentId,
      collectionId: args.collectionId,
      status: args.status,
      limit: Math.max(1, Math.min(Number(args.limit ?? 50), 200)),
      offset: Math.max(0, Number(args.offset ?? 0)),
    });
  }
}
