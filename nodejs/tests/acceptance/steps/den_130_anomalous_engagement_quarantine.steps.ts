import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import type { DenAcceptanceWorld } from "../support/world.js";
import {
  ANOMALOUS_ENGAGEMENT_SPIKE_REASON,
  SubdomainLearningService,
  createInMemorySubdomainLearningPorts,
  type LearningLoopRunResult,
  type LearningPlatform,
  type SubdomainEngagementSample,
  type SubdomainWeightSnapshot,
} from "../../../src/services/subdomainLearning/index.js";

type QuarantineContext = {
  platform: LearningPlatform;
  ports: ReturnType<typeof createInMemorySubdomainLearningPorts>;
  service: SubdomainLearningService;
  initialSnapshot: SubdomainWeightSnapshot | null;
  samples: SubdomainEngagementSample[];
  result: LearningLoopRunResult | null;
  error: Error | null;
};

const contexts = new WeakMap<DenAcceptanceWorld, QuarantineContext>();

function getCtx(world: DenAcceptanceWorld): QuarantineContext {
  const existing = contexts.get(world);
  if (!existing) {
    throw new Error("DEN-130 quarantine scenario context was not initialized.");
  }
  return existing;
}

Given("active subdomain weight snapshots exist for platform {string}", async function (platform: string) {
  const ports = createInMemorySubdomainLearningPorts();
  const service = new SubdomainLearningService(ports.repo, ports.outbox);
  const initialSnapshot = await service.getActiveWeights(platform as LearningPlatform);
  contexts.set(this as DenAcceptanceWorld, {
    platform: platform as LearningPlatform,
    ports,
    service,
    initialSnapshot,
    samples: [],
    result: null,
    error: null,
  });
});

Given("incoming engagement samples include a spike exceeding 5x standard deviation", function () {
  const ctx = getCtx(this as DenAcceptanceWorld);
  ctx.samples = [
    { platform: ctx.platform, subdomain: "ev", sampleCount: 20, meanEngagementRate: 0.04, baselineMean: 0.04, baselineStdDev: 0.005 },
    { platform: ctx.platform, subdomain: "charging", sampleCount: 20, meanEngagementRate: 0.95, baselineMean: 0.04, baselineStdDev: 0.005 },
  ];
});

Given("incoming engagement samples mix a spike with a cross-platform or malformed sample", function () {
  const ctx = getCtx(this as DenAcceptanceWorld);
  ctx.samples = [
    { platform: ctx.platform, subdomain: "charging", sampleCount: 20, meanEngagementRate: 0.95, baselineMean: 0.04, baselineStdDev: 0.005 },
    { platform: "youtube", subdomain: "ev", sampleCount: 20, meanEngagementRate: 0.05, baselineMean: 0.04, baselineStdDev: 0.005 },
  ];
});

When("the DEN-130 learning loop executes pre-execution anomaly detection", async function () {
  const ctx = getCtx(this as DenAcceptanceWorld);
  ctx.result = await ctx.service.runLearningLoop({
    runId: "den130-bdd-1",
    idempotencyKey: "idem-den130-bdd-1",
    platform: ctx.platform,
    samples: ctx.samples,
    dryRun: false,
  });
});

When("the DEN-130 learning loop attempts pre-execution anomaly detection", async function () {
  const ctx = getCtx(this as DenAcceptanceWorld);
  try {
    ctx.result = await ctx.service.runLearningLoop({
      runId: "den130-bdd-invalid",
      idempotencyKey: "idem-den130-bdd-invalid",
      platform: ctx.platform,
      samples: ctx.samples,
      dryRun: false,
    });
  } catch (err) {
    ctx.error = err instanceof Error ? err : new Error(String(err));
  }
});

Then("the anomalous engagement sample is filtered out before subdomain weight calculations", function () {
  const ctx = getCtx(this as DenAcceptanceWorld);
  assert.ok(ctx.result);
  assert.equal(ctx.result.quarantinedSamples.length, 1);
  assert.equal(ctx.result.quarantinedSamples[0].subdomain, "charging");
  const chargingDelta = ctx.result.deltas.find((d) => d.subdomain === "charging");
  assert.equal(chargingDelta, undefined, "Quarantined subdomain must not enter weight delta calculation");
});

Then("the quarantined sample is stored in the audit collection with reason {string}", async function (reason: string) {
  const ctx = getCtx(this as DenAcceptanceWorld);
  const auditRecords = await ctx.ports.repo.listQuarantinedSamples(ctx.platform);
  assert.equal(auditRecords.length, 1);
  assert.equal(auditRecords[0].reason, reason);
  assert.equal(auditRecords[0].reason, ANOMALOUS_ENGAGEMENT_SPIKE_REASON);
  assert.equal(auditRecords[0].subdomain, "charging");
});

Then("event {string} is emitted", function (eventType: string) {
  const ctx = getCtx(this as DenAcceptanceWorld);
  const events = ctx.ports.outboxEvents();
  assert.ok(
    events.some((ev) => ev.type === eventType),
    `Expected outbox event ${eventType}, got ${JSON.stringify(events.map((e) => e.type))}`,
  );
});

Then("the current active subdomain weight snapshot is retained without anomalous corruption", async function () {
  const ctx = getCtx(this as DenAcceptanceWorld);
  const active = await ctx.service.getActiveWeights(ctx.platform);
  assert.equal(active.weights.charging, ctx.initialSnapshot!.weights.charging);
});

Then("the run fails validation with zero quarantined audit records and zero outbox events written", async function () {
  const ctx = getCtx(this as DenAcceptanceWorld);
  assert.ok(ctx.error, "Expected malformed/cross-platform batch to throw SubdomainLearningError");
  assert.equal(ctx.result, null);
  const auditRecords = await ctx.ports.repo.listQuarantinedSamples(ctx.platform);
  assert.equal(auditRecords.length, 0);
  assert.equal(ctx.ports.outboxEvents().length, 0);
});
