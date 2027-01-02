import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  SEVEN_STAGE_JOURNEY_LIMITS,
  runSevenStageDryRunJourney,
  type SevenStageJourneyResult,
} from "../../../src/services/sevenStageJourney/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den80WorldState = {
  heldGateResult: SevenStageJourneyResult | null;
  approvedDryRunResult: SevenStageJourneyResult | null;
  liveHttpCallsAttempted: number;
};

const states = new WeakMap<DenAcceptanceWorld, Den80WorldState>();

function getState(world: DenAcceptanceWorld): Den80WorldState {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den80WorldState = {
    heldGateResult: null,
    approvedDryRunResult: null,
    liveHttpCallsAttempted: 0,
  };
  states.set(world, created);
  return created;
}

Given("fake adapters for all seven DEN stages with dry-run publish gates enabled", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.heldGateResult = null;
  state.approvedDryRunResult = null;
  state.liveHttpCallsAttempted = 0;
});

When("the 7-stage dry-run E2E journey runs end-to-end without and then with explicit DEN-62 operator approval", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const onLiveOutboundAttempt = () => {
    state.liveHttpCallsAttempted += 1;
  };
  state.heldGateResult = await runSevenStageDryRunJourney({
    runId: "den80-bdd-held",
    humanApprovalGranted: false,
    onLiveOutboundAttempt,
  });
  state.approvedDryRunResult = await runSevenStageDryRunJourney({
    runId: "den80-bdd-dryrun",
    humanApprovalGranted: true,
    approvedBy: "owner-operator",
    onLiveOutboundAttempt,
  });
});

Then("all seven stages complete with zero real outbound posts across X, YouTube, Instagram, and TikTok", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.heldGateResult);
  assert.ok(state.approvedDryRunResult);
  assert.equal(state.liveHttpCallsAttempted, 0);
  assert.equal(state.heldGateResult.stages.gate.status, "held_for_human_approval");
  assert.equal(state.heldGateResult.stages.gate.gateErrorCode, "human_approval_required");
  assert.equal(state.heldGateResult.stages.metrics.outboxEventsEmitted, 0);
  assert.equal(state.heldGateResult.outbound.realPostsSent, 0);
  assert.equal(state.approvedDryRunResult.stages.collect.ingestedItems >= 1, true);
  assert.equal(state.approvedDryRunResult.stages.newsletter.itemCount >= 1, true);
  assert.equal(state.approvedDryRunResult.stages.video.status, "completed");
  assert.equal(state.approvedDryRunResult.stages.shorts.shortReady, true);
  assert.equal(state.approvedDryRunResult.stages.gate.status, "approved_dry_run");
  assert.equal(state.approvedDryRunResult.stages.publish.dryRunDispatches, 4);
  assert.equal(state.approvedDryRunResult.stages.metrics.totalPlatformsRecorded, 4);
  assert.equal(state.approvedDryRunResult.outbound.realPostsSent, 0);
  assert.equal(state.approvedDryRunResult.stages.collect.ingestedItems <= SEVEN_STAGE_JOURNEY_LIMITS.maxCollectedItemsPerRun, true);
});
