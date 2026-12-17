import {
  assertValidReplyPlatform,
  buildCommentReplyAuditEntry,
  buildCommentReplyOutboxEvent,
  classifyCommentSafety,
  commentReplyApprovalConfirmationPhrase,
  CommentRepliesError,
  CommentRepliesGateError,
  sanitizeOrBlockDraftReply,
} from "./domain.js";
import type {
  CommentRepliesAuditPort,
  CommentRepliesOutboxPort,
  CommentRepliesRepositoryPort,
  CommentReplyDrafterPort,
  CommentReplyTransportPort,
} from "./ports.js";
import {
  COMMENT_REPLIES_LIMITS,
  type AutonomyLevel,
  type CommentReplyBatchResult,
  type CommentReplyPlatform,
  type ProcessCommentRepliesCommand,
  type ProcessedCommentOutcome,
} from "./types.js";

export function parseCommentRepliesEnabled(
  optionsEnabled?: boolean,
  source: Record<string, string | undefined> = process.env,
): boolean {
  if (optionsEnabled !== undefined) return Boolean(optionsEnabled);
  if (Object.prototype.hasOwnProperty.call(source, "COMMENT_REPLIES_ENABLED")) {
    return String(source.COMMENT_REPLIES_ENABLED ?? "").trim().toLowerCase() !== "false";
  }
  return true;
}

/**
 * Orchestrates DEN-72 comment intake, moderation/safety escalation, bounded local LLM reply
 * drafting, per-platform rate limits, daily caps, DEN-62 human-approval gate, audit log, and outbox.
 */
export class CommentRepliesService {
  private readonly enabled: boolean;
  private readonly platformPerRunLimit: number;
  private readonly dailyCap: number;

  constructor(
    private readonly repo: CommentRepliesRepositoryPort,
    private readonly drafter: CommentReplyDrafterPort,
    private readonly transport: CommentReplyTransportPort,
    private readonly outbox: CommentRepliesOutboxPort,
    private readonly audit: CommentRepliesAuditPort,
    private readonly options: {
      enabled?: boolean;
      platformPerRunLimit?: number;
      dailyCap?: number;
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {
    this.enabled = parseCommentRepliesEnabled(options.enabled, options.envSource);
    this.platformPerRunLimit =
      options.platformPerRunLimit ?? COMMENT_REPLIES_LIMITS.defaultPlatformPerRunLimit;
    this.dailyCap = options.dailyCap ?? COMMENT_REPLIES_LIMITS.defaultDailyCap;
  }

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private async holdAtGate(
    runId: string,
    platform: CommentReplyPlatform | null,
    reason: string,
    now: Date,
  ): Promise<never> {
    await this.audit.record(
      buildCommentReplyAuditEntry({
        runId,
        commentId: null,
        platform,
        action: "gate_held",
        detail: reason,
        now,
      }),
    );
    await this.outbox.append(
      buildCommentReplyOutboxEvent(
        "den.comments.reply.held.v1",
        runId,
        { runId, platform, reason },
        now,
      ),
    );
    throw new CommentRepliesGateError(reason);
  }

  async processComments(
    command: ProcessCommentRepliesCommand,
  ): Promise<CommentReplyBatchResult> {
    if (!this.enabled) {
      throw new CommentRepliesError("CommentRepliesService is disabled by kill-switch.");
    }
    const runId = String(command.runId ?? "").trim();
    const idempotencyKey = String(command.idempotencyKey ?? "").trim();
    if (!runId || !idempotencyKey) {
      throw new CommentRepliesError("runId and idempotencyKey must be non-empty.");
    }
    if (!Array.isArray(command.comments) || command.comments.length === 0) {
      throw new CommentRepliesError("comments must contain at least 1 item.");
    }
    if (command.comments.length > COMMENT_REPLIES_LIMITS.maxCommentsPerRun) {
      throw new CommentRepliesError(
        `comments exceeds maxCommentsPerRun (${COMMENT_REPLIES_LIMITS.maxCommentsPerRun}).`,
      );
    }

    const existing = await this.repo.findByIdempotencyKey(idempotencyKey);
    if (existing) {
      return existing;
    }

    const seenCommentIds = new Set<string>();
    for (const comment of command.comments) {
      assertValidReplyPlatform(comment.platform);
      const commentId = String(comment.commentId ?? "").trim();
      if (!commentId) {
        throw new CommentRepliesError("commentId must be non-empty.");
      }
      if (seenCommentIds.has(commentId)) {
        throw new CommentRepliesError(`Duplicate commentId in batch: ${commentId}.`);
      }
      seenCommentIds.add(commentId);
    }

    const dryRun = command.dryRun ?? true;
    const autonomyLevel: AutonomyLevel = command.autonomyLevel ?? "approval_required";
    const enabledChannels = command.enabledChannels ?? {};
    const now = this.currentDate();
    const dayKey = now.toISOString().slice(0, 10);

    if (!dryRun) {
      const approval = command.humanApproval;
      const expectedPhrase = commentReplyApprovalConfirmationPhrase(runId);
      const approvedBy = String(approval?.approvedBy ?? "").trim();
      if (!approval?.approved || !approvedBy || approval.confirmationPhrase !== expectedPhrase) {
        await this.holdAtGate(
          runId,
          null,
          "DEN-62 publish gate requires explicit human approval and confirmationPhrase.",
          now,
        );
      }
      for (const comment of command.comments) {
        if (enabledChannels[comment.platform] !== true) {
          await this.holdAtGate(
            runId,
            comment.platform,
            `Channel '${comment.platform}' is disabled; real comment replies remain OFF.`,
            now,
          );
        }
      }
    }

    const platformSentInRun = new Map<CommentReplyPlatform, number>();
    let dailyCount = await this.repo.getDailyDispatchCount(dayKey);
    const items: ProcessedCommentOutcome[] = [];

    for (const comment of command.comments) {
      const safety = classifyCommentSafety(comment.text);
      if (!safety.safeForAutoDraft) {
        await this.audit.record(
          buildCommentReplyAuditEntry({
            runId,
            commentId: comment.commentId,
            platform: comment.platform,
            action: "escalated_to_human",
            detail: safety.reason,
            now,
          }),
        );
        await this.outbox.append(
          buildCommentReplyOutboxEvent(
            "den.comments.reply.escalated.v1",
            comment.commentId,
            { runId, platform: comment.platform, reason: safety.reason },
            now,
          ),
        );
        items.push({
          commentId: comment.commentId,
          platform: comment.platform,
          decision: "escalated_to_human",
          escalationReason: safety.reason,
          draftedReply: null,
          replyId: null,
        });
        continue;
      }

      let safeDraft: string;
      try {
        const rawDraft = await this.drafter.draftReply({ runId, comment });
        safeDraft = sanitizeOrBlockDraftReply(rawDraft, COMMENT_REPLIES_LIMITS.maxReplyChars);
      } catch {
        await this.audit.record(
          buildCommentReplyAuditEntry({
            runId,
            commentId: comment.commentId,
            platform: comment.platform,
            action: "escalated_to_human",
            detail: "unsafe_draft_blocked",
            now,
          }),
        );
        await this.outbox.append(
          buildCommentReplyOutboxEvent(
            "den.comments.reply.escalated.v1",
            comment.commentId,
            { runId, platform: comment.platform, reason: "unsafe_draft_blocked" },
            now,
          ),
        );
        items.push({
          commentId: comment.commentId,
          platform: comment.platform,
          decision: "escalated_to_human",
          escalationReason: "unsafe_draft_blocked",
          draftedReply: null,
          replyId: null,
        });
        continue;
      }

      if (dryRun) {
        await this.audit.record(
          buildCommentReplyAuditEntry({
            runId,
            commentId: comment.commentId,
            platform: comment.platform,
            action: "drafted_pending_approval",
            detail: "dry_run_preview",
            now,
          }),
        );
        await this.outbox.append(
          buildCommentReplyOutboxEvent(
            "den.comments.reply.prepared.v1",
            comment.commentId,
            { runId, platform: comment.platform, dryRun: true },
            now,
          ),
        );
        items.push({
          commentId: comment.commentId,
          platform: comment.platform,
          decision: "pending_approval",
          escalationReason: null,
          draftedReply: safeDraft,
          replyId: null,
        });
        continue;
      }

      const sentForPlatform = platformSentInRun.get(comment.platform) ?? 0;
      if (sentForPlatform >= this.platformPerRunLimit) {
        await this.audit.record(
          buildCommentReplyAuditEntry({
            runId,
            commentId: comment.commentId,
            platform: comment.platform,
            action: "rate_limited",
            detail: `limit=${this.platformPerRunLimit}`,
            now,
          }),
        );
        items.push({
          commentId: comment.commentId,
          platform: comment.platform,
          decision: "rate_limited",
          escalationReason: null,
          draftedReply: safeDraft,
          replyId: null,
        });
        continue;
      }

      if (dailyCount >= this.dailyCap) {
        await this.audit.record(
          buildCommentReplyAuditEntry({
            runId,
            commentId: comment.commentId,
            platform: comment.platform,
            action: "daily_cap_reached",
            detail: `dailyCap=${this.dailyCap}`,
            now,
          }),
        );
        items.push({
          commentId: comment.commentId,
          platform: comment.platform,
          decision: "daily_cap_reached",
          escalationReason: null,
          draftedReply: safeDraft,
          replyId: null,
        });
        continue;
      }

      const dispatched = await this.transport.publishReply({
        runId,
        platform: comment.platform,
        commentId: comment.commentId,
        postId: comment.postId,
        replyText: safeDraft,
      });
      platformSentInRun.set(comment.platform, sentForPlatform + 1);
      dailyCount = await this.repo.incrementDailyDispatchCount(dayKey);

      await this.audit.record(
        buildCommentReplyAuditEntry({
          runId,
          commentId: comment.commentId,
          platform: comment.platform,
          action: "dispatched",
          detail: dispatched.replyId,
          now,
        }),
      );
      await this.outbox.append(
        buildCommentReplyOutboxEvent(
          "den.comments.reply.dispatched.v1",
          comment.commentId,
          { runId, platform: comment.platform, replyId: dispatched.replyId },
          now,
        ),
      );
      items.push({
        commentId: comment.commentId,
        platform: comment.platform,
        decision: "dispatched",
        escalationReason: null,
        draftedReply: safeDraft,
        replyId: dispatched.replyId,
      });
    }

    const result: CommentReplyBatchResult = {
      runId,
      idempotencyKey,
      dryRun,
      autonomyLevel,
      items,
      createdAt: now.toISOString(),
    };
    await this.repo.saveBatchResult(result);
    return result;
  }
}
