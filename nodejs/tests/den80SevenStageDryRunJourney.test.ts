import { describe, expect, it } from "vitest";
import {
  SEVEN_STAGE_JOURNEY_LIMITS,
  runSevenStageDryRunJourney,
} from "../src/services/sevenStageJourney/index.js";

describe("DEN-80 Seven-stage family journey dry-run E2E with fakes", () => {
  it("enforces bounded per-run I/O caps and fails closed against live outbound execution by default", async () => {
    expect(SEVEN_STAGE_JOURNEY_LIMITS.maxCollectedItemsPerRun).toBeLessThanOrEqual(25);
    await expect(
      runSevenStageDryRunJourney({
        runId: "   ",
        humanApprovalGranted: false,
      }),
    ).rejects.toThrow(/runId is required/i);
    await expect(
      runSevenStageDryRunJourney({
        runId: "den80-unsafe-live",
        dryRun: false,
        humanApprovalGranted: true,
        approvedBy: "owner-operator",
      }),
    ).rejects.toThrow(/dry_run_required|live_publish_disabled/i);
  });

  it("holds every outbound post at DEN-62 human publish gate when unapproved and executes zero real posts", async () => {
    let liveOutboundCalls = 0;
    const held = await runSevenStageDryRunJourney({
      runId: "den80-unit-held",
      humanApprovalGranted: false,
      onLiveOutboundAttempt: () => {
        liveOutboundCalls += 1;
      },
    });

    expect(liveOutboundCalls).toBe(0);
    expect(held.outbound.realPostsSent).toBe(0);
    expect(held.stages.collect.ingestedItems).toBeGreaterThanOrEqual(1);
    expect(held.stages.newsletter.itemCount).toBeGreaterThanOrEqual(1);
    expect(held.stages.video.status).toBe("completed");
    expect(held.stages.shorts.shortReady).toBe(true);
    expect(held.stages.gate.status).toBe("held_for_human_approval");
    expect(held.stages.gate.gateErrorCode).toBe("human_approval_required");
    expect(held.stages.publish.dryRunDispatches).toBe(0);
    expect(held.stages.publish.blockedByGate).toBe(true);
    expect(held.stages.metrics.outboxEventsEmitted).toBe(0);
  });

  it("completes all seven stages in dry-run after human approval across X, YouTube Shorts, Instagram Reels, and TikTok with zero real outbound posts", async () => {
    let liveOutboundCalls = 0;
    const result = await runSevenStageDryRunJourney({
      runId: "den80-unit-dryrun",
      humanApprovalGranted: true,
      approvedBy: "owner-operator",
      onLiveOutboundAttempt: () => {
        liveOutboundCalls += 1;
      },
    });

    expect(liveOutboundCalls).toBe(0);
    expect(result.outbound.realPostsSent).toBe(0);
    expect(result.stages.collect.ingestedItems).toBe(1);
    expect(result.stages.newsletter.status).toBe("draft_created");
    expect(result.stages.video.status).toBe("completed");
    expect(result.stages.shorts.shortReady).toBe(true);
    expect(result.stages.gate.status).toBe("approved_dry_run");
    expect(result.stages.publish.dryRunDispatches).toBe(4);
    expect(result.stages.publish.xThreadDryRun).toBe(true);
    expect(result.stages.metrics.totalPlatformsRecorded).toBe(4);
    expect(result.stages.metrics.outboxEventsEmitted).toBeGreaterThanOrEqual(2);
  });
});
