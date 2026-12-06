import crypto from "node:crypto";
import { env } from "../../config/env.js";
import { resolveExpectedXUsername } from "../../config/xAccount.js";
import { XPublishError } from "../xPublishError.js";
import type {
  DryRunPublishReceipt,
  HumanApprovalEvidence,
  NewsApprovalPort,
  NewsPublishingRepositoryPort,
  PostedNewsRecord,
  XPostRewriteAgentPort,
  XPublisherPort,
  XPublishingPreflight,
  XPublishingPreflightPort,
} from "./ports.js";
import { containsPublishingSecret } from "./guardrails.js";

export class NewsPublishingError extends Error {}

export const EXPECTED_HITL_X_ACCOUNT = resolveExpectedXUsername();
const REQUIRED_HITL_X_SCOPES = ["tweet.read", "users.read", "tweet.write", "offline.access"];

type HitlPublishIdentity = {
  documentId: string;
  collectionId: string;
  articleId: string;
  language: string;
};

export function hitlPublishConfirmation(args: HitlPublishIdentity): string {
  return [
    "PUBLISH_X",
    String(args.documentId || "").trim(),
    String(args.collectionId || "").trim(),
    String(args.articleId || "").trim(),
    String(args.language || "").trim().toLowerCase(),
    `@${resolveExpectedXUsername()}`,
  ].join("|");
}

export function hitlPreparedPublishConfirmation(args: HitlPublishIdentity & {
  postedNewsId: string;
  contentHash: string;
}): string {
  return [
    "PUBLISH_X",
    String(args.documentId || "").trim(),
    String(args.collectionId || "").trim(),
    String(args.articleId || "").trim(),
    String(args.language || "").trim().toLowerCase(),
    String(args.postedNewsId || "").trim(),
    String(args.contentHash || "").trim(),
    `@${resolveExpectedXUsername()}`,
  ].join("|");
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function newsPublicationDedupeKey(args: { documentId: string; collectionId: string; articleId: string }): string {
  return sha256([args.documentId, args.collectionId, String(args.articleId)].join("|"));
}

function assertSafePost(text: string, sourceUrl: string): void {
  if (!text.trim() || [...text].length > env.X_PREMIUM_POST_MAX_CHARACTERS) {
    throw new NewsPublishingError("X post failed final Premium length validation");
  }
  const outputUrls = text.match(/https?:\/\/[^\s]+/gi) ?? [];
  if (outputUrls.some((url) => url !== sourceUrl) || outputUrls.length > 1) {
    throw new NewsPublishingError("X post contains an unapproved source link");
  }
  if (containsPublishingSecret(text)) throw new NewsPublishingError("X post failed final DLP validation");
}

export class NewsPublishingService {
  constructor(
    private readonly repository: NewsPublishingRepositoryPort,
    private readonly agent: XPostRewriteAgentPort,
    private readonly publisher: XPublisherPort,
    private readonly hitl?: {
      approval: NewsApprovalPort;
      preflight: XPublishingPreflightPort;
      now?: () => Date;
      publisherMode?: "dry-run" | "live";
      resolvePublisherMode?: () => Promise<"dry-run" | "live">;
      publisherLiveEnabled?: boolean;
    },
  ) {}

  private async effectivePublisherMode(): Promise<"dry-run" | "live"> {
    if (this.hitl?.resolvePublisherMode) return this.hitl.resolvePublisherMode();
    if (this.hitl?.publisherMode) return this.hitl.publisherMode;
    return String(process.env.PUBLISHER_MODE || "").trim().toLowerCase() === "dry-run" ? "dry-run" : "live";
  }

  private async checkHitlPreflight(): Promise<XPublishingPreflight> {
    if (!this.hitl) throw new NewsPublishingError("HITL publishing is not configured");
    const expectedAccount = resolveExpectedXUsername();
    if ((await this.effectivePublisherMode()) === "dry-run") {
      return {
        connected: true,
        mode: "dry-run",
        dryRun: true,
        username: expectedAccount,
        scopes: [...REQUIRED_HITL_X_SCOPES],
        accessTokenExpiresAt: new Date((this.hitl.now?.() ?? new Date()).getTime() + 3_600_000).toISOString(),
      };
    }
    const xPreflight = await this.hitl.preflight.check();
    const grantedScopes = new Set(xPreflight.scopes.map((scope) => String(scope).trim()));
    const missingScopes = REQUIRED_HITL_X_SCOPES.filter((scope) => !grantedScopes.has(scope));
    if (!xPreflight.connected || xPreflight.username.toLowerCase() !== expectedAccount) {
      throw new NewsPublishingError(`HITL publishing requires the managed @${expectedAccount} account`);
    }
    if (missingScopes.length) {
      throw new NewsPublishingError(`X publishing preflight is missing scopes: ${missingScopes.join(", ")}`);
    }
    return { ...xPreflight, mode: "live", dryRun: false };
  }

  private hitlIdentity(args: { documentId: string; collectionId: string; articleId: string; language: string }) {
    const command = {
      documentId: String(args.documentId || "").trim(),
      collectionId: String(args.collectionId || "").trim(),
      articleId: String(args.articleId || "").trim(),
      language: String(args.language || "").trim().toLowerCase(),
    };
    if (!command.documentId || !command.collectionId) {
      throw new NewsPublishingError("Document and collection are required for HITL publishing");
    }
    if (!/^[a-f\d]{24}$/i.test(command.articleId)) {
      throw new NewsPublishingError("articleId must be a valid MongoDB ObjectId");
    }
    if (command.language !== "tr") {
      throw new NewsPublishingError("HITL publishing requires a Turkish news variant");
    }
    return command;
  }

  async prepareNewsForApproval(args: {
    documentId: string;
    collectionId: string;
    articleId: string;
    language: string;
  }) {
    const command = this.hitlIdentity(args);
    const xPreflight = await this.checkHitlPreflight();
    const context = await this.repository.getReviewContext(command);
    const dedupeKey = newsPublicationDedupeKey(command);
    const existing = await this.repository.findByDedupeKey(dedupeKey);
    if (existing) {
      if (existing.status === "posting") throw new NewsPublishingError("This X post already has a publication in progress");
      if (existing.status === "uncertain") throw new NewsPublishingError("X delivery is uncertain; reconcile the X account before retrying");
      return {
        xPreflight,
        preview: {
          item: existing,
          alreadyPrepared: existing.status !== "posted",
          alreadyPosted: existing.status === "posted",
        },
      };
    }
    const rewrite = await this.agent.rewrite(context);
    assertSafePost(rewrite.text, context.url);
    const reservation = await this.repository.reserve({
      dedupeKey,
      context,
      rewrite,
      contentHash: sha256(rewrite.text),
      humanApproval: undefined,
      status: "pending_approval",
    });
    return {
      xPreflight,
      preview: {
        item: reservation.record,
        alreadyPrepared: !reservation.created,
        alreadyPosted: reservation.record.status === "posted",
      },
    };
  }

  async publishApprovedNews(args: {
    documentId: string;
    collectionId: string;
    articleId: string;
    language: string;
    humanApproval?: HumanApprovalEvidence;
  }): Promise<{ item: PostedNewsRecord; alreadyPosted: boolean }> {
    if (!/^[a-f\d]{24}$/i.test(args.articleId)) {
      throw new NewsPublishingError("articleId must be a valid MongoDB ObjectId");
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
        humanApproval: args.humanApproval,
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

  async approveAndPublishNews(args: {
    documentId: string;
    collectionId: string;
    articleId: string;
    language: string;
    actor: string;
    postedNewsId: string;
    confirmation: string;
  }) {
    const command = this.hitlIdentity(args);
    const actor = String(args.actor || "").trim().slice(0, 200);
    if (!actor || /[\u0000-\u001f\u007f]/.test(actor)) {
      throw new NewsPublishingError("A valid human actor is required for HITL publishing");
    }
    const postedNewsId = String(args.postedNewsId || "").trim();
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(postedNewsId)) {
      throw new NewsPublishingError("A prepared postedNewsId is required for HITL publishing");
    }
    const prepared = await this.repository.findById(postedNewsId);
    if (!prepared
      || prepared.newsletterDocumentId !== command.documentId
      || prepared.collectionId !== command.collectionId
      || prepared.articleId !== command.articleId
      || prepared.language !== command.language) {
      throw new NewsPublishingError("Prepared X draft does not match the selected news item");
    }
    if (String(args.confirmation || "") !== hitlPreparedPublishConfirmation({
      ...command,
      postedNewsId,
      contentHash: prepared.contentHash,
    })) {
      throw new NewsPublishingError("HITL publish confirmation does not match the selected news item");
    }
    const xPreflight = await this.checkHitlPreflight();
    if (prepared.status === "posted") {
      return { humanApproval: null, xPreflight, publication: { item: prepared, alreadyPosted: true } };
    }
    if (prepared.status === "dry_run") {
      const expectedAccount = resolveExpectedXUsername();
      const receipt: DryRunPublishReceipt = {
        mode: "dry-run",
        posted: false,
        id: prepared.xPostId || `dryrun_${prepared.id}`,
        rendered: prepared.rewrittenText,
        wouldPostTo: `@${expectedAccount}`,
        ts: (prepared.postedAt ?? new Date()).toISOString(),
      };
      const existingApproval = prepared.approvalHistory?.length
        ? prepared.approvalHistory[prepared.approvalHistory.length - 1]
        : null;
      return {
        humanApproval: existingApproval,
        xPreflight,
        dryRun: true,
        receipt,
        publication: { item: prepared, alreadyPosted: false, dryRun: true, receipt },
      };
    }
    if (prepared.status === "posting" || prepared.status === "uncertain") {
      throw new NewsPublishingError(
        prepared.status === "uncertain"
          ? "X delivery is uncertain; reconcile the X account before retrying"
          : "This X post already has a publication in progress",
      );
    }
    if (!["pending_approval", "failed"].includes(prepared.status)) {
      throw new NewsPublishingError("Prepared X draft is not awaiting publication approval");
    }

    const hitl = this.hitl;
    if (!hitl) throw new NewsPublishingError("HITL publishing is not configured");
    const confirmedAt = (hitl.now?.() ?? new Date()).toISOString();
    const expectedAccount = resolveExpectedXUsername();
    const humanApproval: HumanApprovalEvidence = {
      action: "approve_and_publish_x",
      actor,
      account: expectedAccount,
      confirmedAt,
    };
    await hitl.approval.approveNewsItem({
      documentId: command.documentId,
      collectionId: command.collectionId,
      articleId: command.articleId,
      approved: true,
      actor,
      note: `HITL prepared draft publish confirmed for @${expectedAccount} at ${confirmedAt}`,
    });
    const item = await this.repository.activateForPublishing({
      id: prepared.id,
      dedupeKey: prepared.dedupeKey,
      humanApproval,
    });
    assertSafePost(item.rewrittenText, item.sourceUrl);
    if ((await this.effectivePublisherMode()) === "dry-run") {
      const receipt: DryRunPublishReceipt = {
        mode: "dry-run",
        posted: false,
        id: `dryrun_${item.id}`,
        rendered: item.rewrittenText,
        wouldPostTo: `@${expectedAccount}`,
        ts: confirmedAt,
      };
      const dryRunItem = this.repository.markDryRun
        ? await this.repository.markDryRun(item.id, receipt, humanApproval)
        : { ...item, status: "dry_run", xPostId: receipt.id, postedAt: new Date(receipt.ts) };
      return {
        humanApproval,
        xPreflight,
        dryRun: true,
        receipt,
        publication: { item: dryRunItem, alreadyPosted: false, dryRun: true, receipt },
      };
    }

    const liveEnabled = this.hitl.publisherLiveEnabled
      ?? (String(process.env.PUBLISHER_LIVE_ENABLED || "true").trim().toLowerCase() === "true");
    if (!liveEnabled) {
      await this.repository.markFailed(item.id, "failed", "Live X publishing is disabled by PUBLISHER_LIVE_ENABLED=false");
      throw new NewsPublishingError("Live X publishing requires PUBLISHER_LIVE_ENABLED=true");
    }

    let publication;
    try {
      const posted = await this.publisher.post(item.rewrittenText);
      publication = { item: await this.repository.markPosted(item.id, posted), alreadyPosted: false };
    } catch (error) {
      const status = error instanceof XPublishError && error.outcome === "failed" ? "failed" : "uncertain";
      await this.repository.markFailed(item.id, status, error instanceof Error ? error.message : String(error));
      throw new NewsPublishingError(
        status === "uncertain"
          ? "X delivery outcome is uncertain; automatic retry is blocked"
          : (error instanceof Error ? error.message : "X publication failed"),
      );
    }
    return { humanApproval, xPreflight, publication };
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
