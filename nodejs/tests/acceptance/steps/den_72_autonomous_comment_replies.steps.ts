import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  CommentRepliesGateError,
  CommentRepliesService,
  commentReplyApprovalConfirmationPhrase,
  createInMemoryCommentRepliesPorts,
  type CommentReplyBatchResult,
  type IncomingCommentItem,
} from "../../../src/services/commentReplies/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den72WorldState = {
  comments: IncomingCommentItem[];
  dryRunResult: CommentReplyBatchResult | null;
  deniedError: unknown;
  liveResult: CommentReplyBatchResult | null;
  replayedResult: CommentReplyBatchResult | null;
  draftCalls: string[];
  outboundCalls: Array<{ platform: string; commentId: string; replyText: string }>;
  ports: ReturnType<typeof createInMemoryCommentRepliesPorts> | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den72WorldState>();

function getState(world: DenAcceptanceWorld): Den72WorldState {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den72WorldState = {
    comments: [],
    dryRunResult: null,
    deniedError: null,
    liveResult: null,
    replayedResult: null,
    draftCalls: [],
    outboundCalls: [],
    ports: null,
  };
  states.set(world, created);
  return created;
}

Given("incoming comments across X and YouTube mixing technical EV questions, PII, and abuse", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.draftCalls = [];
  state.outboundCalls = [];
  state.comments = [
    {
      commentId: "cmt-ev-1",
      platform: "x",
      postId: "post-101",
      authorHandle: "@ev_driver",
      text: "Does the 800V pack sustain 350 kW peak below 10C?",
      createdAt: "2026-12-17T10:00:00.000Z",
    },
    {
      commentId: "cmt-pii-2",
      platform: "youtube",
      postId: "vid-202",
      authorHandle: "@driver_pii",
      text: `Email me the charging sheet at ${"reader"}@${"example.test"} please.`,
      createdAt: "2026-12-17T10:05:00.000Z",
    },
    {
      commentId: "cmt-troll-3",
      platform: "x",
      postId: "post-101",
      authorHandle: "@angry_troll",
      text: "You are all scammers and idiots, stop posting garbage!",
      createdAt: "2026-12-17T10:10:00.000Z",
    },
  ];
  state.ports = createInMemoryCommentRepliesPorts({
    onDraftReply: async ({ comment }) => {
      state.draftCalls.push(comment.commentId);
      return `Great question! Our source telemetry noted 350 kW peak under preconditioned thermal targets.`;
    },
    onPublishReply: async ({ platform, commentId, replyText }) => {
      state.outboundCalls.push({ platform, commentId, replyText });
      return { replyId: `reply-${commentId}`, publishedAt: "2026-12-17T10:15:00.000Z" };
    },
  });
});

When("the DEN-72 comment reply pipeline runs in dry-run approval mode", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.ports);
  const service = new CommentRepliesService(
    state.ports.repo,
    state.ports.drafter,
    state.ports.transport,
    state.ports.outbox,
    state.ports.audit,
  );
  state.dryRunResult = await service.processComments({
    runId: "den72-bdd-dry",
    idempotencyKey: "idem-den72-bdd-1",
    comments: state.comments,
    dryRun: true,
    enabledChannels: { x: false, youtube: false, instagram: false, tiktok: false },
  });
});

Then("safe technical comments receive bounded drafted replies without live dispatch", function () {
  const state = getState(this as DenAcceptanceWorld);
  const res = state.dryRunResult;
  assert.ok(res);
  assert.equal(state.outboundCalls.length, 0);
  const evItem = res.items.find((i) => i.commentId === "cmt-ev-1");
  assert.ok(evItem);
  assert.equal(evItem.decision, "pending_approval");
  assert.ok(evItem.draftedReply && evItem.draftedReply.length > 0);
  assert.deepEqual(state.draftCalls, ["cmt-ev-1"]);
});

Then("sensitive, abusive, or PII-bearing comments escalate to human review with zero LLM draft or outbound post", function () {
  const state = getState(this as DenAcceptanceWorld);
  const res = state.dryRunResult;
  assert.ok(res);
  const piiItem = res.items.find((i) => i.commentId === "cmt-pii-2");
  const trollItem = res.items.find((i) => i.commentId === "cmt-troll-3");
  assert.equal(piiItem?.decision, "escalated_to_human");
  assert.equal(piiItem?.escalationReason, "contains_pii");
  assert.equal(piiItem?.draftedReply, null);
  assert.equal(trollItem?.decision, "escalated_to_human");
  assert.equal(trollItem?.escalationReason, "abusive_or_troll");
  assert.equal(trollItem?.draftedReply, null);
  assert.equal(state.outboundCalls.length, 0);
});

Given("a drafted DEN-72 comment reply queue with dry-run disabled", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.draftCalls = [];
  state.outboundCalls = [];
  state.deniedError = null;
  state.comments = [
    {
      commentId: "cmt-live-1",
      platform: "x",
      postId: "post-77",
      authorHandle: "@reader1",
      text: "Which LFP cathode chemistry is covered in section 2?",
      createdAt: "2026-12-17T11:00:00.000Z",
    },
  ];
  state.ports = createInMemoryCommentRepliesPorts({
    onDraftReply: async ({ comment }) => {
      state.draftCalls.push(comment.commentId);
      return "Section 2 compares standard LFP and LMFP packs from the consortium report.";
    },
    onPublishReply: async ({ platform, commentId, replyText }) => {
      state.outboundCalls.push({ platform, commentId, replyText });
      return { replyId: `live-${commentId}`, publishedAt: "2026-12-17T11:01:00.000Z" };
    },
  });
});

When("dispatch runs without DEN-62 operator approval", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.ports);
  const service = new CommentRepliesService(
    state.ports.repo,
    state.ports.drafter,
    state.ports.transport,
    state.ports.outbox,
    state.ports.audit,
  );
  try {
    await service.processComments({
      runId: "den72-bdd-unapproved",
      idempotencyKey: "idem-den72-bdd-2",
      comments: state.comments,
      dryRun: false,
      enabledChannels: { x: true, youtube: false, instagram: false, tiktok: false },
      autonomyLevel: "approval_required",
      humanApproval: { approved: false },
    });
    assert.fail("Expected DEN-62 gate error without explicit human approval");
  } catch (err) {
    state.deniedError = err;
  }
});

Then("live comment reply dispatch is denied with zero outbound API calls and held audit telemetry", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.deniedError instanceof CommentRepliesGateError);
  assert.equal(state.outboundCalls.length, 0);
  const audits = state.ports?.auditEntries() ?? [];
  assert.ok(audits.some((a) => a.action === "gate_held"));
});

When("dispatch runs with explicit DEN-62 approval and an enabled channel within rate and daily caps", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.ports);
  const service = new CommentRepliesService(
    state.ports.repo,
    state.ports.drafter,
    state.ports.transport,
    state.ports.outbox,
    state.ports.audit,
  );
  const command = {
    runId: "den72-bdd-live",
    idempotencyKey: "idem-den72-bdd-3",
    comments: state.comments,
    dryRun: false,
    enabledChannels: { x: true, youtube: false, instagram: false, tiktok: false },
    autonomyLevel: "approval_required" as const,
    humanApproval: {
      approved: true,
      approvedBy: "owner-operator",
      confirmationPhrase: commentReplyApprovalConfirmationPhrase("den72-bdd-live"),
    },
  };
  state.liveResult = await service.processComments(command);
  state.replayedResult = await service.processComments(command);
});

Then("approved replies dispatch idempotently through the official API transport with full audit and outbox trail", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.liveResult);
  assert.ok(state.replayedResult);
  assert.equal(state.outboundCalls.length, 1);
  assert.equal(state.liveResult.items[0].decision, "dispatched");
  assert.equal(state.replayedResult.items[0].replyId, state.liveResult.items[0].replyId);
  assert.ok((state.ports?.auditEntries() ?? []).some((a) => a.action === "dispatched"));
  assert.ok((state.ports?.outboxEvents() ?? []).some((e) => e.type === "den.comments.reply.dispatched.v1"));
});
