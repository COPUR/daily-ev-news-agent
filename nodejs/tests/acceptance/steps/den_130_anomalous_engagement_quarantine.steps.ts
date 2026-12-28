import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  ANOMALOUS_ENGAGEMENT_SPIKE_REASON,
  SubdomainLearningService,
  createInMemorySubdomainLearningPorts,
  type LearningLoopRunResult,
  type SubdomainEngagementSample,
  type SubdomainWeightSnapshot,
} from "../../../src/services/subdomainLearning/index.js";

type QuarantineContext = {
  ports: ReturnType<typeof createInMemorySubdomainLearningPorts>;
  service: SubdomainLearningService;
  initialSnapshot: SubdomainWeightSnapshot | null;
  samples: SubdomainEngagementSample[];
  result: LearningLoopRunResult | null;
};

let ctx: QuarantineContext;

Given("active subdomain weight snapshots exist for platform {string}", async (platform: string) => {
  const ports = createInMemorySubdomainLearningPorts();
  const service = new SubdomainLearningService(ports.repo, ports.outbox);
  const initialSnapshot = await service.getActiveWeights(platform as any);
  ctx = {
    ports,
    service,
    initialSnapshot,
    samples: [],
    result: null,
  };
});

Given("incoming engagement samples include a spike exceeding 5x standard deviation", () => {
  ctx.samples = [
    { platform: "x", subdomain: "ev", sampleCount: 20, meanEngagementRate: 0.04, baselineMean: 0.04, baselineStdDev: 0.005 },
    { platform: "x", subdomain: "charging", sampleCount: 20, meanEngagementRate: 0.95, baselineMean: 0.04, baselineStdDev: 0.005 },
  ];
});

When("the DEN-130 learning loop executes pre-execution anomaly detection", async () => {
  ctx.result = await ctx.service.runLearningLoop({
    runId: "den130-bdd-1",
    idempotencyKey: "idem-den130-bdd-1",
    platform: "x",
    samples: ctx.samples,
    dryRun: false,
  });
});

Then("the anomalous engagement sample is filtered out before subdomain weight calculations", () => {
  assert.ok(ctx.result);
  assert.equal(ctx.result.quarantinedSamples.length, 1);
  assert.equal(ctx.result.quarantinedSamples[0].subdomain, "charging");
  const chargingDelta = ctx.result.deltas.find((d) => d.subdomain === "charging");
  assert.equal(chargingDelta, undefined, "Quarantined subdomain must not enter weight delta calculation");
});

Then("the quarantined sample is stored in the audit collection with reason {string}", async (reason: string) => {
  const auditRecords = await ctx.ports.repo.listQuarantinedSamples("x");
  assert.equal(auditRecords.length, 1);
  assert.equal(auditRecords[0].reason, reason);
  assert.equal(auditRecords[0].reason, ANOMALOUS_ENGAGEMENT_SPIKE_REASON);
  assert.equal(auditRecords[0].subdomain, "charging");
});

Then("event {string} is emitted", (eventType: string) => {
  const events = ctx.ports.outboxEvents();
  assert.ok(
    events.some((ev) => ev.type === eventType),
    `Expected outbox event ${eventType}, got ${JSON.stringify(events.map((e) => e.type))}`,
  );
});

Then("the current active subdomain weight snapshot is retained without anomalous corruption", async () => {
  const active = await ctx.service.getActiveWeights("x");
  assert.equal(active.weights.charging, ctx.initialSnapshot!.weights.charging);
});
