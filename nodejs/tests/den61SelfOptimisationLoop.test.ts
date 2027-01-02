import { describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import {
  InMemorySelfOptimisationOutbox,
  InMemorySelfOptimisationRepository,
  SELF_OPTIMISATION_ASYNCAPI_CONTRACT,
  SELF_OPTIMISATION_IO_BUDGETS,
  SELF_OPTIMISATION_OPENAPI_CONTRACT,
  SelfOptimisationError,
  SelfOptimisationService,
  type SelfOptimisationTelemetryEvent,
} from "../src/services/selfOptimisation/index.js";

function createService(enabled = true) {
  const repo = new InMemorySelfOptimisationRepository();
  const outbox = new InMemorySelfOptimisationOutbox();
  const service = new SelfOptimisationService(
    repo,
    outbox,
    () => new Date("2026-12-15T05:12:00Z"),
    { enabled },
  );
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
      actor: "owner",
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
      actor: "owner",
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
        actor: "owner",
        reason: "invalid",
      }),
    ).rejects.toBeInstanceOf(SelfOptimisationError);
  });

  it("enforces bounded O(1) repository I/O budget and kill-switch flag per operation", async () => {
    const repo = new InMemorySelfOptimisationRepository();
    const outbox = new InMemorySelfOptimisationOutbox();
    let repoReads = 0;
    let repoWrites = 0;
    const meteredRepo: typeof repo = Object.assign(Object.create(Object.getPrototypeOf(repo)), repo, {
      async findIdempotency(key: string) {
        repoReads += 1;
        return repo.findIdempotency(key);
      },
      async getExperiment(id: string) {
        repoReads += 1;
        return repo.getExperiment(id);
      },
      async getAssignment(experimentId: string, subjectId: string) {
        repoReads += 1;
        return repo.getAssignment(experimentId, subjectId);
      },
      async saveExperiment(exp: Parameters<typeof repo.saveExperiment>[0]) {
        repoWrites += 1;
        return repo.saveExperiment(exp);
      },
      async saveAssignment(assignment: Parameters<typeof repo.saveAssignment>[0]) {
        repoWrites += 1;
        return repo.saveAssignment(assignment);
      },
      async saveIdempotency(key: string, value: unknown) {
        repoWrites += 1;
        return repo.saveIdempotency(key, value);
      },
      async getActiveTuning() {
        repoReads += 1;
        return repo.getActiveTuning();
      },
      async getTuningVersion(version: number) {
        repoReads += 1;
        return repo.getTuningVersion(version);
      },
      async saveTuningSnapshot(snapshot: Parameters<typeof repo.saveTuningSnapshot>[0]) {
        repoWrites += 1;
        return repo.saveTuningSnapshot(snapshot);
      },
    });

    const prevFlag = process.env.SELF_OPTIMISATION_ENABLED;
    try {
      delete process.env.SELF_OPTIMISATION_ENABLED;
      const defaultDisabledService = new SelfOptimisationService(
        meteredRepo,
        outbox,
        () => new Date("2026-12-15T05:12:00Z"),
      );
      await expect(
        defaultDisabledService.createExperiment({
          idempotencyKey: "k-disabled-unset",
          experimentId: "exp_disabled_unset",
          dimension: "topics",
          hypothesis: "Unset SELF_OPTIMISATION_ENABLED must fail closed",
          controlVariant: { variantId: "c", label: "Control", config: {} },
          treatmentVariant: { variantId: "t", label: "Treatment", config: {} },
        }),
      ).rejects.toMatchObject({ code: "self_optimisation_disabled", statusCode: 503 });

      for (const falsyValue of ["", "0", "no", "off", " false "]) {
        process.env.SELF_OPTIMISATION_ENABLED = falsyValue;
        const envOffService = new SelfOptimisationService(
          meteredRepo,
          outbox,
          () => new Date("2026-12-15T05:12:00Z"),
        );
        await expect(
          envOffService.createExperiment({
            idempotencyKey: `k-disabled-${falsyValue.trim() || "empty"}`,
            experimentId: "exp_disabled_env",
            dimension: "topics",
            hypothesis: "Non-true SELF_OPTIMISATION_ENABLED must fail closed",
            controlVariant: { variantId: "c", label: "Control", config: {} },
            treatmentVariant: { variantId: "t", label: "Treatment", config: {} },
          }),
        ).rejects.toMatchObject({ code: "self_optimisation_disabled" });
      }
    } finally {
      if (prevFlag === undefined) delete process.env.SELF_OPTIMISATION_ENABLED;
      else process.env.SELF_OPTIMISATION_ENABLED = prevFlag;
    }

    const disabledService = new SelfOptimisationService(
      meteredRepo,
      outbox,
      () => new Date("2026-12-15T05:12:00Z"),
      { enabled: false },
    );
    await expect(
      disabledService.createExperiment({
        idempotencyKey: "k-disabled",
        experimentId: "exp_disabled",
        dimension: "topics",
        hypothesis: "Kill switch blocks mutations cleanly",
        controlVariant: { variantId: "c", label: "Control", config: {} },
        treatmentVariant: { variantId: "t", label: "Treatment", config: {} },
      }),
    ).rejects.toBeInstanceOf(SelfOptimisationError);
    expect(repoReads).toBe(0);
    expect(repoWrites).toBe(0);

    const telemetryEvents: SelfOptimisationTelemetryEvent[] = [];
    const enabledService = new SelfOptimisationService(
      meteredRepo,
      outbox,
      () => new Date("2026-12-15T05:12:00Z"),
      { enabled: true, telemetry: (ev) => telemetryEvents.push(ev) },
    );
    expect(env.SELF_OPTIMISATION_ENABLED).toBe(false);
    await enabledService.createExperiment({
      idempotencyKey: "k-io-1",
      experimentId: "exp_io_budget",
      dimension: "thumbnails",
      hypothesis: "High-contrast EV thumbnails lift CTR",
      controlVariant: { variantId: "c", label: "Control", config: {} },
      treatmentVariant: { variantId: "t", label: "High contrast", config: {} },
    });
    expect(repoReads).toBeLessThanOrEqual(SELF_OPTIMISATION_IO_BUDGETS.createExperiment.maxReads);
    expect(repoWrites).toBeLessThanOrEqual(SELF_OPTIMISATION_IO_BUDGETS.createExperiment.maxWrites);
    expect(telemetryEvents.some((ev) => ev.op === "createExperiment" && ev.ok)).toBe(true);

    repoReads = 0;
    repoWrites = 0;
    await enabledService.assignSubject({
      idempotencyKey: "k-io-assign-1",
      experimentId: "exp_io_budget",
      subjectId: "subj_99",
    });
    expect(repoReads).toBeLessThanOrEqual(SELF_OPTIMISATION_IO_BUDGETS.assignSubject.maxReads);
    expect(repoWrites).toBeLessThanOrEqual(SELF_OPTIMISATION_IO_BUDGETS.assignSubject.maxWrites);

    repoReads = 0;
    repoWrites = 0;
    await enabledService.concludeExperiment({
      idempotencyKey: "k-io-conclude-1",
      experimentId: "exp_io_budget",
      winnerVariantId: "t",
      metricsByVariant: {
        c: { impressions: 200, engagements: 10 },
        t: { impressions: 200, engagements: 30 },
      },
      actor: "owner",
    });
    expect(repoReads).toBeLessThanOrEqual(SELF_OPTIMISATION_IO_BUDGETS.concludeExperiment.maxReads);
    expect(repoWrites).toBeLessThanOrEqual(SELF_OPTIMISATION_IO_BUDGETS.concludeExperiment.maxWrites);

    repoReads = 0;
    repoWrites = 0;
    await enabledService.rollbackTuning({
      idempotencyKey: "k-io-rb-1",
      targetVersion: 1,
      actor: "owner",
      reason: "io budget check",
    });
    expect(repoReads).toBeLessThanOrEqual(SELF_OPTIMISATION_IO_BUDGETS.rollbackTuning.maxReads);
    expect(repoWrites).toBeLessThanOrEqual(SELF_OPTIMISATION_IO_BUDGETS.rollbackTuning.maxWrites);
  });

  it("rejects prototype-pollution keys, unbounded strings, invalid metric samples, and invalid rollback versions", async () => {
    const { service } = createService(true);

    await expect(
      service.createExperiment({
        idempotencyKey: "k-bad-proto",
        experimentId: "exp_bad_proto",
        dimension: "titles",
        hypothesis: "Reject __proto__ prompt templateId",
        controlVariant: { variantId: "c", label: "Control", config: {} },
        treatmentVariant: { variantId: "t", label: "Treat", config: {} },
        promptPatch: { templateId: "__proto__", systemHint: "pollute" },
      }),
    ).rejects.toMatchObject({ code: "invalid_experiment" });

    await expect(
      service.createExperiment({
        idempotencyKey: "k-bad-weight",
        experimentId: "exp_bad_weight",
        dimension: "topics",
        hypothesis: "Reject non-number weight override",
        controlVariant: { variantId: "c", label: "Control", config: {} },
        treatmentVariant: { variantId: "t", label: "Treat", config: {} },
        weightOverrides: { novelty: "bad" as unknown as number },
      }),
    ).rejects.toMatchObject({ code: "invalid_experiment" });

    await expect(
      service.createExperiment({
        idempotencyKey: "k-bad-len",
        experimentId: "x".repeat(200),
        dimension: "topics",
        hypothesis: "Reject oversized experimentId",
        controlVariant: { variantId: "c", label: "Control", config: {} },
        treatmentVariant: { variantId: "t", label: "Treat", config: {} },
      }),
    ).rejects.toMatchObject({ code: "invalid_experiment" });

    await service.createExperiment({
      idempotencyKey: "k-ok-metrics",
      experimentId: "exp_bad_metrics",
      dimension: "titles",
      hypothesis: "Reject 0 impressions or engagements > impressions",
      controlVariant: { variantId: "c", label: "Control", config: {} },
      treatmentVariant: { variantId: "t", label: "Treat", config: {} },
    });

    await expect(
      service.concludeExperiment({
        idempotencyKey: "k-bad-m1",
        experimentId: "exp_bad_metrics",
        winnerVariantId: "t",
        metricsByVariant: { t: { impressions: 0, engagements: 0 } },
        actor: "owner",
      }),
    ).rejects.toMatchObject({ code: "invalid_variant" });

    await expect(
      service.concludeExperiment({
        idempotencyKey: "k-bad-m2",
        experimentId: "exp_bad_metrics",
        winnerVariantId: "t",
        metricsByVariant: { t: { impressions: 10, engagements: 15 } },
        actor: "owner",
      }),
    ).rejects.toMatchObject({ code: "invalid_variant" });

    await expect(
      service.rollbackTuning({
        idempotencyKey: "k-bad-rb-0",
        targetVersion: 0,
        actor: "owner",
        reason: "non-positive version",
      }),
    ).rejects.toMatchObject({ code: "invalid_experiment" });
  });
});
