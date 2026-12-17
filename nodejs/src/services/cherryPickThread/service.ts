import {
  buildCherryPickOutboxEvent,
  buildNewsletterArtifact,
  cherryPickApprovalConfirmationPhrase,
  CherryPickThreadError,
  CherryPickThreadGateError,
  composeNewsletterXThread,
  rankAndPickCandidates,
  resolveCherryPickMaxCharsFromEnv,
} from "./domain.js";
import type {
  CherryPickThreadOutboxPort,
  CherryPickThreadRepositoryPort,
  XThreadTransportPort,
} from "./ports.js";
import type {
  CherryPickDispatchOutcome,
  CherryPickThreadResult,
  RunCherryPickThreadCommand,
} from "./types.js";

export function parseCherryPickThreadEnabled(
  optionsEnabled?: boolean,
  source: Record<string, string | undefined> = process.env,
): boolean {
  if (optionsEnabled !== undefined) return Boolean(optionsEnabled);
  if (Object.prototype.hasOwnProperty.call(source, "CHERRY_PICK_THREAD_ENABLED")) {
    return String(source.CHERRY_PICK_THREAD_ENABLED ?? "").trim().toLowerCase() !== "false";
  }
  return true;
}

/**
 * Orchestrates idempotent engagement-scored cherry-picking, newsletter assembly,
 * attributed one-post-per-item X thread composition, DEN-62 human-approval fail-closed gating,
 * and CloudEvents outbox emission.
 */
export class CherryPickThreadService {
  private readonly enabled: boolean;

  constructor(
    private readonly repo: CherryPickThreadRepositoryPort,
    private readonly outbox: CherryPickThreadOutboxPort,
    private readonly transport: XThreadTransportPort,
    private readonly options: {
      enabled?: boolean;
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {
    this.enabled = parseCherryPickThreadEnabled(options.enabled, options.envSource);
  }

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  async run(command: RunCherryPickThreadCommand): Promise<CherryPickThreadResult> {
    if (!this.enabled) {
      throw new CherryPickThreadError("CherryPickThreadService is disabled by kill-switch.");
    }
    const runId = String(command.runId ?? "").trim();
    const idempotencyKey = String(command.idempotencyKey ?? "").trim();
    if (!runId || !idempotencyKey) {
      throw new CherryPickThreadError("runId and idempotencyKey must be non-empty.");
    }

    const existing = await this.repo.findByIdempotencyKey(idempotencyKey);
    if (existing) {
      return existing;
    }

    const pickedItems = rankAndPickCandidates(
      command.candidates,
      command.subdomainWeights,
      command.maxItems,
    );
    const newsletter = buildNewsletterArtifact(command.editionDate, pickedItems);
    const maxCharsPerPost =
      command.maxCharsPerPost ?? resolveCherryPickMaxCharsFromEnv(this.options.envSource);
    const thread = composeNewsletterXThread(command.editionDate, pickedItems, maxCharsPerPost);

    const dryRun = command.dryRun ?? true;
    const channelEnabled = command.channelEnabled ?? false;
    const now = this.currentDate();

    let dispatch: CherryPickDispatchOutcome;
    if (dryRun) {
      dispatch = {
        status: "dry_run_preview",
        dryRun: true,
        channelEnabled,
        approvedBy: null,
        publishedPostIds: [],
        publishedUrls: [],
      };
      const result: CherryPickThreadResult = {
        runId,
        idempotencyKey,
        pickedItems,
        newsletter,
        thread,
        dispatch,
        createdAt: now.toISOString(),
      };
      await this.repo.put(result);
      await this.outbox.append(
        buildCherryPickOutboxEvent(
          "den.cherrypick.thread.prepared.v1",
          runId,
          {
            runId,
            editionDate: newsletter.editionDate,
            itemCount: pickedItems.length,
            postCount: thread.posts.length,
            dryRun: true,
          },
          now,
        ),
      );
      return result;
    }

    if (!channelEnabled) {
      await this.outbox.append(
        buildCherryPickOutboxEvent(
          "den.cherrypick.thread.held.v1",
          runId,
          { runId, reason: "channel_disabled" },
          now,
        ),
      );
      throw new CherryPickThreadGateError("X channel is disabled; real publishing remains OFF.");
    }

    const approval = command.humanApproval;
    const expectedPhrase = cherryPickApprovalConfirmationPhrase(runId);
    const approvedBy = String(approval?.approvedBy ?? "").trim();
    if (!approval?.approved || !approvedBy || approval.confirmationPhrase !== expectedPhrase) {
      await this.outbox.append(
        buildCherryPickOutboxEvent(
          "den.cherrypick.thread.held.v1",
          runId,
          { runId, reason: "den62_human_approval_required" },
          now,
        ),
      );
      throw new CherryPickThreadGateError(
        "DEN-62 publish gate requires explicit human approval and confirmationPhrase.",
      );
    }

    const publishedPostIds: string[] = [];
    const publishedUrls: string[] = [];
    let previousPostId: string | null = null;
    for (const post of thread.posts) {
      const outcome = await this.transport.publishPost({
        runId,
        postIndex: post.index,
        text: post.text,
        replyToPostId: previousPostId,
        dryRun: false,
      });
      previousPostId = outcome.postId;
      publishedPostIds.push(outcome.postId);
      if (outcome.url) {
        publishedUrls.push(outcome.url);
      }
    }

    dispatch = {
      status: "dispatched",
      dryRun: false,
      channelEnabled: true,
      approvedBy,
      publishedPostIds,
      publishedUrls,
    };

    const result: CherryPickThreadResult = {
      runId,
      idempotencyKey,
      pickedItems,
      newsletter,
      thread,
      dispatch,
      createdAt: now.toISOString(),
    };
    await this.repo.put(result);
    await this.outbox.append(
      buildCherryPickOutboxEvent(
        "den.cherrypick.thread.dispatched.v1",
        runId,
        {
          runId,
          approvedBy,
          postCount: publishedPostIds.length,
          rootPostId: publishedPostIds[0] ?? null,
        },
        now,
      ),
    );
    return result;
  }
}
