import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  SUBDOMAIN_LEARNING_LIMITS,
  SubdomainLearningService,
  classifyNewsSubdomain,
  createInMemorySubdomainLearningPorts,
  type LearningLoopRunResult,
  type SubdomainEngagementSample,
} from "../../../src/services/subdomainLearning/index.js";
import { rankAndPickCandidates } from "../../../src/services/cherryPickThread/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den71WorldState = {
  classifiedSubdomains: string[];
  samples: SubdomainEngagementSample[];
  dryRunResult: LearningLoopRunResult | null;
  appliedResult: LearningLoopRunResult | null;
  rolledBackVersion: number | null;
  ports: ReturnType<typeof createInMemorySubdomainLearningPorts> | null;
  service: SubdomainLearningService | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den71WorldState>();

function getState(world: DenAcceptanceWorld): Den71WorldState {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den71WorldState = {
    classifiedSubdomains: [],
    samples: [],
    dryRunResult: null,
    appliedResult: null,
    rolledBackVersion: null,
    ports: null,
    service: null,
  };
  states.set(world, created);
  return created;
}

Given("classified EV ecosystem stories and DEN-68 engagement summaries per subdomain and platform", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.classifiedSubdomains = [
    classifyNewsSubdomain({ title: "800V megawatt CCS charger corridor expansion", summary: "Fast charging" }),
    classifyNewsSubdomain({ title: "EU EV import tariff and battery regulation update", summary: "Policy" }),
    classifyNewsSubdomain({ title: "Apple CarPlay next-gen EV dashboard firmware", summary: "Cockpit" }),
  ];
  assert.deepEqual(state.classifiedSubdomains, ["charging", "regulation_tariffs", "apple"]);

  state.samples = [
    {
      platform: "x",
      subdomain: "charging",
      sampleCount: 18,
      meanEngagementRate: 0.095,
    },
    {
      platform: "x",
      subdomain: "regulation_tariffs",
      sampleCount: 3, // Below minimum-sample threshold -> held unchanged
      meanEngagementRate: 0.15,
    },
    {
      platform: "x",
      subdomain: "ai",
      sampleCount: 25,
      meanEngagementRate: 0.08,
    },
  ];
  state.ports = createInMemorySubdomainLearningPorts();
  state.service = new SubdomainLearningService(state.ports.repo, state.ports.outbox);
});

When("the DEN-71 learning loop runs in dry-run mode", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.service);
  state.dryRunResult = await state.service.runLearningLoop({
    runId: "den71-bdd-dry",
    idempotencyKey: "idem-den71-bdd-1",
    platform: "x",
    samples: state.samples,
    dryRun: true,
  });
});

Then("proposed per-subdomain weight updates obey step-size, decay, floor\\/cap, and minimum-sample rules without mutating active weights", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.dryRunResult);
  assert.ok(state.service);
  assert.equal(state.dryRunResult.dryRun, true);
  assert.equal(state.dryRunResult.applied, false);

  const chargingDelta = state.dryRunResult.deltas.find((d) => d.subdomain === "charging");
  const tariffDelta = state.dryRunResult.deltas.find((d) => d.subdomain === "regulation_tariffs");
  assert.ok(chargingDelta && chargingDelta.proposedWeight > chargingDelta.previousWeight);
  assert.ok(
    Math.abs(chargingDelta.proposedWeight - chargingDelta.previousWeight) <=
      SUBDOMAIN_LEARNING_LIMITS.maxStepSize + 1e-6,
  );
  assert.ok(tariffDelta && tariffDelta.reason === "below_min_samples");
  assert.equal(tariffDelta.proposedWeight, tariffDelta.previousWeight);

  const activeBeforeApply = await state.service.getActiveWeights("x");
  assert.equal(activeBeforeApply.version, 1);
});

When("the learning loop applies the update and feeds DEN-S2 scoring", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.service);
  state.appliedResult = await state.service.runLearningLoop({
    runId: "den71-bdd-apply",
    idempotencyKey: "idem-den71-bdd-2",
    platform: "x",
    samples: state.samples,
    dryRun: false,
  });
  assert.equal(state.appliedResult.snapshot.version, 2);

  const activeMap = await state.service.readWeightsForCherryPick("x");
  const ranked = rankAndPickCandidates(
    [
      {
        articleId: "a-charging",
        title: "Charging news",
        summary: "Charging summary",
        sourceName: "GridEV",
        sourceUrl: "https://gridev.example/1",
        subdomain: "charging",
        trendVelocity: 5.0,
        sourceQuality: 0.8,
      },
      {
        articleId: "a-tariff",
        title: "Tariff news",
        summary: "Tariff summary",
        sourceName: "PolicyEV",
        sourceUrl: "https://policyev.example/1",
        subdomain: "regulation_tariffs",
        trendVelocity: 5.0,
        sourceQuality: 0.8,
      },
    ],
    activeMap,
    2,
  );
  assert.equal(ranked[0].articleId, "a-charging");

  const rolled = await state.service.rollbackWeights({
    idempotencyKey: "idem-den71-bdd-3",
    platform: "x",
    targetVersion: 1,
    reason: "verify rollback",
  });
  state.rolledBackVersion = rolled.version;
});

Then("active weights update to a versioned snapshot consumed by DEN-S2 and support rollback to the previous version", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.service);
  assert.ok(state.appliedResult);
  assert.equal(state.appliedResult.applied, true);
  assert.equal(state.rolledBackVersion, 3);
  const history = await state.service.listWeightHistory("x");
  assert.equal(history.length, 3);
});
