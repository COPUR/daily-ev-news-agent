import { describe, expect, it } from "vitest";
import {
  InMemorySelfOptimisationOutbox,
  InMemorySelfOptimisationRepository,
  SELF_OPTIMISATION_ASYNCAPI_CONTRACT,
  SELF_OPTIMISATION_OPENAPI_CONTRACT,
  SelfOptimisationError,
  SelfOptimisationService,
} from "../src/services/selfOptimisation/index.js";

function createService() {
  const repo = new InMemorySelfOptimisationRepository();
  const outbox = new InMemorySelfOptimisationOutbox();
  const service = new SelfOptimisationService(repo, outbox, () => new Date("2026-12-15T05:12:00Z"));
  return { repo, outbox, service };
}

describe("DEN-61 Self-optimisation loop (A/B experiments, trend/prompt feedback, reversible versions)", () => {
  it("defines OpenAPI 3.1 and AsyncAPI 3.0 contracts with experiment.assigned.v1 and experiment.concluded.v1", () => {
    expect(SELF_OPTIMISATION_OPENAPI_CONTRACT.openapi).toBe("3.1.0");
    expect(SELF_OPTIMISATION_OPENAPI_CONTRACT.paths["/self-optimisation/experiments"]).toBeDefined();
    expect(SELF_OPTIMISATION_OPENAPI_CONTRACT.paths["/self-optimisation/experiments/{experimentId}/conclude"]).toBeDefined();
    expect(SELF_OPTIMISATION_ASYNCAPI_CONTRACT.asyncapi).toBe("3.0.0");
    expect(SELF_OPTIMISATION_ASYNCAPI_CONTRACT.channels["experiment.assigned.v1"]).toBeDefined();
    expect(SELF_OPTIMISATION_ASYNCAPI_CONTRACT.channels["experiment.concluded.v1"]).toBeDefined();
  });

  it("creates A/B experiments across topics/titles/thumbnails/posting_time, assigns deterministically, and emits CloudEvents outbox idempotently", async () => {
    const { outbox, service } = createService();

    const exp = await service.createExperiment({
      idempotencyKey: "k-create-1",
      experimentId: "exp_title_001",
      dimension: "titles",
      hypothesis: "Question-led Turkish EV titles lift CTR by >= 10%",
      controlVariant: { variantId: "v_ctrl", label: "Standard headline", config: { titleStyle: "declarative" } },
      treatmentVariant: { variantId: "v_treat", label: "Question hook", config: { titleStyle: "question" } },
      weightOverrides: { novelty: 0.35, engagementVelocity: 0.45 },
      promptPatch: { templateId: "headline_tr_v1", systemHint: "Soru ile basla, somut veri ekle." },
    });

    expect(exp.status).toBe("running");
    expect(exp.dimension).toBe("titles");

    const dup = await service.createExperiment({
      idempotencyKey: "k-create-1",
      experimentId: "exp_title_001",
      dimension: "titles",
      hypothesis: "Question-led Turkish EV titles lift CTR by >= 10%",
      controlVariant: { variantId: "v_ctrl", label: "Standard headline", config: { titleStyle: "declarative" } },
      treatmentVariant: { variantId: "v_treat", label: "Question hook", config: { titleStyle: "question" } },
    });
    expect(dup.deduplicated).toBe(true);

    const a1 = await service.assignSubject({
      idempotencyKey: "k-assign-1",
      experimentId: "exp_title_001",
      subjectId: "story_1001",
    });
    const a2 = await service.assignSubject({
      idempotencyKey: "k-assign-2",
      experimentId: "exp_title_001",
      subjectId: "story_1001",
    });
    expect(a1.variantId).toBe(a2.variantId);
    expect(["v_ctrl", "v_treat"]).toContain(a1.variantId);
    expect(outbox.list().filter((e) => e.topic === "experiment.assigned.v1")).toHaveLength(2);

    const a1Replay = await service.assignSubject({
      idempotencyKey: "k-assign-1",
      experimentId: "exp_title_001",
      subjectId: "story_1001",
    });
    expect(a1Replay.deduplicated).toBe(true);
    expect(outbox.list().filter((e) => e.topic === "experiment.assigned.v1")).toHaveLength(2);
  });

  it("concludes experiment, updates versioned trend weights & prompt templates, and rolls back cleanly", async () => {
    const { outbox, service } = createService();

    const baseline = await service.getActiveTuning();
    expect(baseline.version).toBe(1);
    expect(baseline.trendWeights.novelty).toBeGreaterThan(0);

    await service.createExperiment({
      idempotencyKey: "k-create-2",
      experimentId: "exp_posting_002",
      dimension: "posting_time",
      hypothesis: "08:30 GST window outperforms 14:00 GST window",
      controlVariant: { variantId: "v_1400", label: "14:00 GST", config: { slot: "14:00" } },
      treatmentVariant: { variantId: "v_0830", label: "08:30 GST", config: { slot: "08:30" } },
      weightOverrides: { engagementVelocity: 0.5, sourceAuthority: 0.3 },
      promptPatch: { templateId: "headline_tr_v2", systemHint: "Sabah ozetini kisa tut." },
    });

    const concluded = await service.concludeExperiment({
      idempotencyKey: "k-conclude-2",
      experimentId: "exp_posting_002",
      winnerVariantId: "v_0830",
      metricsByVariant: {
        v_ctrl: { impressions: 1000, engagements: 50 },
        v_1400: { impressions: 1000, engagements: 50 },
        v_0830: { impressions: 1000, engagements: 140 },
      },
      actor: "ali",
    });

    expect(concluded.status).toBe("concluded");
    expect(concluded.winnerVariantId).toBe("v_0830");
    expect(concluded.appliedTuningVersion).toBe(2);

    const v2 = await service.getActiveTuning();
    expect(v2.version).toBe(2);
    expect(v2.trendWeights.engagementVelocity).toBe(0.5);
    expect(v2.promptTemplates.headline_tr_v2).toBe("Sabah ozetini kisa tut.");
    expect(outbox.list().filter((e) => e.topic === "experiment.concluded.v1")).toHaveLength(1);

    const rolledBack = await service.rollbackTuning({
      idempotencyKey: "k-rb-2",
      targetVersion: 1,
      actor: "ali",
      reason: "revert after quality check",
    });
    expect(rolledBack.version).toBe(3);
    expect(rolledBack.restoredFromVersion).toBe(1);
    expect(rolledBack.trendWeights.engagementVelocity).toBe(baseline.trendWeights.engagementVelocity);
    expect(rolledBack.promptTemplates.headline_tr_v2).toBeUndefined();

    await expect(
      service.rollbackTuning({
        idempotencyKey: "k-rb-bad",
        targetVersion: 999,
        actor: "ali",
        reason: "invalid",
      }),
    ).rejects.toBeInstanceOf(SelfOptimisationError);
  });
});
