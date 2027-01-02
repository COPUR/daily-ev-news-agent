import { describe, expect, it, vi } from "vitest";
import {
  COMMENT_REPLIES_LIMITS,
  CommentRepliesError,
  CommentRepliesGateError,
  CommentRepliesService,
  classifyCommentSafety,
  commentReplyApprovalConfirmationPhrase,
  createInMemoryCommentRepliesPorts,
  sanitizeOrBlockDraftReply,
  type IncomingCommentItem,
} from "../src/services/commentReplies/index.js";

function evComment(id = "c-1"): IncomingCommentItem {
  return {
    commentId: id,
    platform: "x",
    postId: "p-1",
    authorHandle: "@reader",
    text: "What was the peak kW curve measured on that 800V pack?",
    createdAt: "2026-12-17T10:00:00.000Z",
  };
}

describe("DEN-72 autonomous comment replies with moderation policy, rate limits & DEN-62 gate", () => {
  it("escalates PII, politics, medical/financial advice, and abuse/trolls to human review", () => {
    expect(classifyCommentSafety(`Can you email me at ${"driver"}@${"example.test"}?`)).toEqual({
      safeForAutoDraft: false,
      reason: "contains_pii",
    });
    expect(classifyCommentSafety("Call +1-555-234-5678 for details")).toEqual({
      safeForAutoDraft: false,
      reason: "contains_pii",
    });
    expect(classifyCommentSafety("Should I invest my savings in TSLA stock tomorrow?")).toEqual({
      safeForAutoDraft: false,
      reason: "prohibited_topic_financial_medical_politics",
    });
    expect(classifyCommentSafety("Which party election candidate supports this tariff?")).toEqual({
      safeForAutoDraft: false,
      reason: "prohibited_topic_financial_medical_politics",
    });
    expect(classifyCommentSafety("Is battery offgassing a medical cure or treatment?")).toEqual({
      safeForAutoDraft: false,
      reason: "prohibited_topic_financial_medical_politics",
    });
    expect(classifyCommentSafety("Total scammers and idiot bots!")).toEqual({
      safeForAutoDraft: false,
      reason: "abusive_or_troll",
    });
    expect(classifyCommentSafety("How much cobalt reduction does the LMFP cell achieve?")).toEqual({
      safeForAutoDraft: true,
      reason: null,
    });

    expect(() => sanitizeOrBlockDraftReply("Buy stocks right now!", 280)).toThrow(CommentRepliesError);
    expect(() => sanitizeOrBlockDraftReply(`Contact ${"user"}@${"example.test"}`, 280)).toThrow(CommentRepliesError);
    expect(sanitizeOrBlockDraftReply("Telemetry peaked at 350 kW cleanly.", 280)).toBe(
      "Telemetry peaked at 350 kW cleanly.",
    );
  });

  it("defaults to dry-run approval mode, blocks unapproved live dispatch, and enforces per-platform & daily caps", async () => {
    const publishSpy = vi.fn();
    const draftSpy = vi.fn();
    const ports = createInMemoryCommentRepliesPorts({
      onDraftReply: async ({ comment }) => {
        draftSpy(comment.commentId);
        return `Verified telemetry from source for ${comment.commentId}.`;
      },
      onPublishReply: async (req) => {
        publishSpy(req);
        return { replyId: `r-${req.commentId}`, publishedAt: "2026-12-17T10:15:00.000Z" };
      },
    });
    const service = new CommentRepliesService(
      ports.repo,
      ports.drafter,
      ports.transport,
      ports.outbox,
      ports.audit,
      {
        platformPerRunLimit: 2,
        dailyCap: 3,
      },
    );

    const dry = await service.processComments({
      runId: "den72-dry-1",
      idempotencyKey: "idem-den72-unit-1",
      comments: [evComment("c-1")],
    });
    expect(dry.dryRun).toBe(true);
    expect(publishSpy).toHaveBeenCalledTimes(0);
    expect(dry.items[0].decision).toBe("pending_approval");

    await expect(
      service.processComments({
        runId: "den72-no-approval",
        idempotencyKey: "idem-den72-unit-2",
        comments: [evComment("c-2")],
        dryRun: false,
        enabledChannels: { x: true, youtube: false, instagram: false, tiktok: false },
        humanApproval: { approved: false },
      }),
    ).rejects.toThrow(CommentRepliesGateError);
    expect(publishSpy).toHaveBeenCalledTimes(0);

    await expect(
      service.processComments({
        runId: "den72-channel-disabled",
        idempotencyKey: "idem-den72-unit-3",
        comments: [evComment("c-2")],
        dryRun: false,
        enabledChannels: { x: false, youtube: false, instagram: false, tiktok: false },
        humanApproval: {
          approved: true,
          approvedBy: "owner",
          confirmationPhrase: commentReplyApprovalConfirmationPhrase("den72-channel-disabled"),
        },
      }),
    ).rejects.toThrow(CommentRepliesGateError);
    expect(publishSpy).toHaveBeenCalledTimes(0);

    // Per-platform rate limit (2) and daily cap (3 across runs)
    const batch1 = await service.processComments({
      runId: "den72-live-1",
      idempotencyKey: "idem-den72-unit-4",
      comments: [evComment("c-10"), evComment("c-11"), evComment("c-12")],
      dryRun: false,
      enabledChannels: { x: true, youtube: false, instagram: false, tiktok: false },
      humanApproval: {
        approved: true,
        approvedBy: "owner",
        confirmationPhrase: commentReplyApprovalConfirmationPhrase("den72-live-1"),
      },
    });
    expect(batch1.items.map((i) => i.decision)).toEqual(["dispatched", "dispatched", "rate_limited"]);
    expect(publishSpy).toHaveBeenCalledTimes(2);

    // Daily cap (3) allows 1 more dispatch then stops the 2nd
    const batch2 = await service.processComments({
      runId: "den72-live-2",
      idempotencyKey: "idem-den72-unit-5",
      comments: [evComment("c-20"), evComment("c-21")],
      dryRun: false,
      enabledChannels: { x: true, youtube: false, instagram: false, tiktok: false },
      humanApproval: {
        approved: true,
        approvedBy: "owner",
        confirmationPhrase: commentReplyApprovalConfirmationPhrase("den72-live-2"),
      },
    });
    expect(batch2.items.map((i) => i.decision)).toEqual(["dispatched", "daily_cap_reached"]);
    expect(publishSpy).toHaveBeenCalledTimes(3);

    // Idempotent replay performs 0 additional drafts or publishes
    const replay = await service.processComments({
      runId: "den72-live-2",
      idempotencyKey: "idem-den72-unit-5",
      comments: [evComment("c-20"), evComment("c-21")],
      dryRun: false,
      enabledChannels: { x: true, youtube: false, instagram: false, tiktok: false },
      humanApproval: {
        approved: true,
        approvedBy: "owner",
        confirmationPhrase: commentReplyApprovalConfirmationPhrase("den72-live-2"),
      },
    });
    expect(replay.items[0].replyId).toBe(batch2.items[0].replyId);
    expect(publishSpy).toHaveBeenCalledTimes(3);
  });

  it("enforces bounded intake, kill-switch flag, and blocks unsafe LLM draft output", async () => {
    const ports = createInMemoryCommentRepliesPorts({
      onDraftReply: async () => "Send your phone +1-555-111-2222 and invest in stock!",
    });
    const disabledService = new CommentRepliesService(
      ports.repo,
      ports.drafter,
      ports.transport,
      ports.outbox,
      ports.audit,
      { envSource: { COMMENT_REPLIES_ENABLED: "false" } },
    );
    await expect(
      disabledService.processComments({
        runId: "den72-off",
        idempotencyKey: "idem-den72-unit-6",
        comments: [evComment("c-off")],
      }),
    ).rejects.toThrow(CommentRepliesError);

    const activeService = new CommentRepliesService(
      ports.repo,
      ports.drafter,
      ports.transport,
      ports.outbox,
      ports.audit,
    );
    const oversized = Array.from({ length: COMMENT_REPLIES_LIMITS.maxCommentsPerRun + 1 }, (_, i) =>
      evComment(`c-over-${i}`),
    );
    await expect(
      activeService.processComments({
        runId: "den72-over",
        idempotencyKey: "idem-den72-unit-7",
        comments: oversized,
      }),
    ).rejects.toThrow(CommentRepliesError);

    // Unsafe LLM output is blocked and escalated instead of dispatched
    const unsafeDraftRes = await activeService.processComments({
      runId: "den72-unsafe-draft",
      idempotencyKey: "idem-den72-unit-8",
      comments: [evComment("c-safe-in-unsafe-out")],
      dryRun: true,
    });
    expect(unsafeDraftRes.items[0].decision).toBe("escalated_to_human");
    expect(unsafeDraftRes.items[0].escalationReason).toBe("unsafe_draft_blocked");
    expect(unsafeDraftRes.items[0].draftedReply).toBeNull();
  });
});
