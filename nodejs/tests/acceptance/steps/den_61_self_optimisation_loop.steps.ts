import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  InMemorySelfOptimisationOutbox,
  InMemorySelfOptimisationRepository,
  SelfOptimisationService,
} from "../../../src/services/selfOptimisation/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den61State = {
  service: SelfOptimisationService | null;
  outbox: InMemorySelfOptimisationOutbox | null;
  baselineEngagementWeight: number;
  v2EngagementWeight: number;
  rolledBackEngagementWeight: number;
  rolledBackVersion: number;
};

const states = new WeakMap<DenAcceptanceWorld, Den61State>();

function getState(world: DenAcceptanceWorld): Den61State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den61State = {
    service: null,
    outbox: null,
    baselineEngagementWeight: 0,
    v2EngagementWeight: 0,
    rolledBackEngagementWeight: 0,
    rolledBackVersion: 0,
  };
  states.set(world, created);
  return created;
}

Given("an active self-optimisation service with baseline version 1 trend weights and prompts", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const repo = new InMemorySelfOptimisationRepository();
  const outbox = new InMemorySelfOptimisationOutbox();
  const service = new SelfOptimisationService(
    repo,
    outbox,
    () => new Date("2026-12-15T05:12:00Z"),
    { enabled: true },
  );
  state.service = service;
  state.outbox = outbox;
  const baseline = await service.getActiveTuning();
  state.baselineEngagementWeight = baseline.trendWeights.engagementVelocity;
});

When("an A\\/B title experiment is created, assigned idempotently, concluded with a winner, and rolled back", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.service);
  await state.service.createExperiment({
    idempotencyKey: "k-bdd-create",
    experimentId: "exp_bdd_title",
    dimension: "titles",
    hypothesis: "Question hooks increase clicks",
    controlVariant: { variantId: "ctrl", label: "Control", config: { style: "plain" } },
    treatmentVariant: { variantId: "treat", label: "Treatment", config: { style: "question" } },
    weightOverrides: { engagementVelocity: 0.55 },
    promptPatch: { templateId: "tr_title_exp", systemHint: "Kisa soru basligi kullan." },
  });
  await state.service.assignSubject({
    idempotencyKey: "k-bdd-assign",
    experimentId: "exp_bdd_title",
    subjectId: "story_bdd_1",
  });
  await state.service.assignSubject({
    idempotencyKey: "k-bdd-assign",
    experimentId: "exp_bdd_title",
    subjectId: "story_bdd_1",
  });
  await state.service.concludeExperiment({
    idempotencyKey: "k-bdd-conclude",
    experimentId: "exp_bdd_title",
    winnerVariantId: "treat",
    metricsByVariant: {
      ctrl: { impressions: 500, engagements: 20 },
      treat: { impressions: 500, engagements: 75 },
    },
    actor: "owner",
  });
  const v2 = await state.service.getActiveTuning();
  state.v2EngagementWeight = v2.trendWeights.engagementVelocity;

  const rb = await state.service.rollbackTuning({
    idempotencyKey: "k-bdd-rb",
    targetVersion: 1,
    actor: "owner",
    reason: "bdd rollback verification",
  });
  state.rolledBackVersion = rb.version;
  state.rolledBackEngagementWeight = rb.trendWeights.engagementVelocity;
});

Then("CloudEvents experiment.assigned.v1 and experiment.concluded.v1 are emitted and versioned weights\\/prompts roll back cleanly", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.outbox);
  const topics = state.outbox.list().map((e) => e.topic);
  assert.equal(topics.filter((t) => t === "experiment.assigned.v1").length, 1);
  assert.equal(topics.filter((t) => t === "experiment.concluded.v1").length, 1);
  assert.equal(state.v2EngagementWeight, 0.55);
  assert.equal(state.rolledBackVersion, 3);
  assert.equal(state.rolledBackEngagementWeight, state.baselineEngagementWeight);
});
