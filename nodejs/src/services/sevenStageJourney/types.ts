import type { ChannelPlatform } from "../channels/ports.js";
import type { ShortsPlatform } from "../shortsPublishing/types.js";

export const SEVEN_STAGE_JOURNEY_LIMITS = {
  maxCollectedItemsPerRun: 25,
  maxPlatformsPerRun: 4,
  defaultDryRun: true,
} as const;

export interface SevenStageJourneyInput {
  runId: string;
  dryRun?: boolean;
  humanApprovalGranted: boolean;
  approvedBy?: string;
  now?: Date;
  onLiveOutboundAttempt?: (channel: string) => void;
}

export interface SevenStageJourneyResult {
  runId: string;
  dryRun: true;
  stages: {
    collect: {
      status: "completed";
      ingestedItems: number;
      errorsCount: number;
    };
    newsletter: {
      status: "draft_created";
      dailyPostId: string;
      selectedCount: number;
      itemCount: number;
    };
    video: {
      status: "completed";
      mediaRunId: string;
      pipelineStatus: string;
      outputPath: string | null;
    };
    shorts: {
      status: "packaged";
      shortId: string;
      shortReady: boolean;
      aspectRatio: "9:16";
    };
    gate: {
      status: "held_for_human_approval" | "approved_dry_run";
      approvalRequired: true;
      gateErrorCode: string | null;
    };
    publish: {
      status: "blocked_at_gate" | "completed_dry_run";
      blockedByGate: boolean;
      dryRunDispatches: number;
      platforms: ShortsPlatform[];
      xThreadDryRun: boolean;
      xPostedLive: boolean;
    };
    metrics: {
      status: "completed" | "skipped_unapproved";
      totalPlatformsRecorded: number;
      platforms: ChannelPlatform[];
      totalReach: number;
      outboxEventsEmitted: number;
    };
  };
  outbound: {
    realPostsSent: number;
    dryRunDispatches: number;
  };
}
