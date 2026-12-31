import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import type { LlmGatewayPort, LlmGatewayTaskRequest, LlmGatewayTaskResponse } from "../src/services/llmGateway/index.js";
import { EDITORIAL_RECOMMENDATION_TASK_ID } from "../src/services/editorialHarness/contracts.js";
import type {
  EditorialHarnessLeasePort,
  EditorialHarnessLedgerPort,
  EditorialHarnessWorkItem,
  EditorialHarnessWorkQueuePort,
} from "../src/services/editorialHarness/ports.js";
import { EditorialShadowRunner } from "../src/services/editorialHarness/shadowRunner.js";
import {
  EditorialHarnessWorker,
  EditorialHarnessWorkerConfigError,
  editorialHarnessWorkerRuntimeConfig,
  validateEditorialHarnessWorkerConfig,
  type EditorialHarnessWorkerConfig,
} from "../src/services/editorialHarness/worker.js";
import { startWorkerHealthServer } from "../src/infrastructure/editorialHarness/workerRuntime.js";

const repositoryRoot = path.resolve(process.cwd(), "..");
const overlayDir = path.join(repositoryRoot, "k8s", "overlays", "editorial-harness-worker");

function validConfig(overrides: Partial<EditorialHarnessWorkerConfig> = {}): EditorialHarnessWorkerConfig {
  return {
    enabled: true,
    shadowMode: "observe",
    replicaSetRequired: true,
    haRequired: true,
    capacityApproved: true,
    ownerApproved: true,
    pollIntervalMs: 30_000,
    leaseName: "editorial_harness_worker",
    leaseTtlMs: 120_000,
    batchSize: 2,
    workerId: "editorial-harness-worker-pod-1",
    healthHost: "0.0.0.0",
    healthPort: 8090,
    ...overrides,
  };
}

function workItem(index: number): EditorialHarnessWorkItem {
  return {
    pipelineRunId: `pipeline-run-${index}`,
    articles: [
      {
        articleId: index.toString(16).padStart(24, "0"),
        title: `EV Charging Network Expansion ${index}`,
        summary: `Fast charging corridor expanded by 40 sites in region ${index}.`,
        fallbackText: `Fast charging corridor expanded by 40 sites in region ${index}.`,
        url: `https://example.com/ev/${index}`,
        topic: "EV",
        language: "en",
      },
    ],
  };
}

function makeGateway(): Pick<LlmGatewayPort, "executeTask"> & { executeTask: ReturnType<typeof vi.fn> } {
  return {
    executeTask: vi.fn(async (request: LlmGatewayTaskRequest): Promise<LlmGatewayTaskResponse> => ({
      provider: "local",
      endpointUrl: "http://daily-ev-news-llm:8081",
      model: "local-model",
      durationMs: 7,
      request: {},
      response: {},
      content: JSON.stringify({
        decision: "review",
        headline: "Charging expansion update",
        summary: "The supplied source supports a review recommendation.",
        rationale: "Relevant EV infrastructure news.",
        evidenceQuotes: [String((request.messages[1]?.content || "").match(/Summary: ([^\n]+)/)?.[1] || "")],
        citedSourceUrls: [String((request.messages[1]?.content || "").match(/Source URL: (https?:\/\/\S+)/)?.[1] || "")],
        confidence: 0.82,
      }),
      reasoning: null,
      task: {
        id: EDITORIAL_RECOMMENDATION_TASK_ID,
        toolMode: "none",
        allowedToolNames: [],
      },
    })),
  };
}

function makeLedger(): EditorialHarnessLedgerPort & { startRun: ReturnType<typeof vi.fn> } {
  let counter = 0;
  return {
    startRun: vi.fn(async () => ({ id: `run-${++counter}`, startedAt: new Date() })),
    appendStep: vi.fn(async () => undefined),
    completeRun: vi.fn(async () => undefined),
    failRun: vi.fn(async () => undefined),
    recordEvaluation: vi.fn(async () => undefined),
  };
}

function makeShadowRunner(gateway = makeGateway(), ledger = makeLedger()) {
  const runner = new EditorialShadowRunner(gateway, ledger, () => ({
    mode: "observe",
    provider: "local",
    model: "local-model",
    timeoutMs: 5_000,
    maxArticles: 1,
    circuitFailureThreshold: 3,
    circuitCooldownMs: 60_000,
  }));
  return { runner, gateway, ledger };
}

describe("DEN-29 / HARN-011 EditorialHarnessWorker config validation", () => {
  it("accepts a valid approved replica-set worker configuration", () => {
    expect(() => validateEditorialHarnessWorkerConfig(validConfig())).not.toThrow();
  });

  it("fails closed when capacity approval is missing", () => {
    expect(() => validateEditorialHarnessWorkerConfig(validConfig({ capacityApproved: false }))).toThrow(
      EditorialHarnessWorkerConfigError,
    );
  });

  it("fails closed when owner approval is missing", () => {
    expect(() => validateEditorialHarnessWorkerConfig(validConfig({ ownerApproved: false }))).toThrow(
      EditorialHarnessWorkerConfigError,
    );
  });

  it("fails closed when MongoDB replica set enforcement is disabled", () => {
    expect(() => validateEditorialHarnessWorkerConfig(validConfig({ replicaSetRequired: false }))).toThrow(
      EditorialHarnessWorkerConfigError,
    );
  });

  it("fails closed on out-of-range bounds or invalid leaseName", () => {
    expect(() => validateEditorialHarnessWorkerConfig(validConfig({ pollIntervalMs: 100 }))).toThrow(
      EditorialHarnessWorkerConfigError,
    );
    expect(() => validateEditorialHarnessWorkerConfig(validConfig({ leaseTtlMs: 1_000 }))).toThrow(
      EditorialHarnessWorkerConfigError,
    );
    expect(() => validateEditorialHarnessWorkerConfig(validConfig({ batchSize: 0 }))).toThrow(
      EditorialHarnessWorkerConfigError,
    );
    expect(() => validateEditorialHarnessWorkerConfig(validConfig({ leaseName: "bad lease!" }))).toThrow(
      EditorialHarnessWorkerConfigError,
    );
    expect(() => validateEditorialHarnessWorkerConfig(validConfig({ healthPort: 80 }))).toThrow(
      EditorialHarnessWorkerConfigError,
    );
    expect(() => validateEditorialHarnessWorkerConfig(validConfig({ enabled: false, capacityApproved: false }))).not.toThrow();
  });

  it("defaults runtime worker configuration to disabled and unapproved (fail-closed)", () => {
    const runtime = editorialHarnessWorkerRuntimeConfig();
    expect(runtime.enabled).toBe(false);
    expect(runtime.capacityApproved).toBe(false);
    expect(runtime.ownerApproved).toBe(false);
    expect(runtime.replicaSetRequired).toBe(true);
  });
});

describe("DEN-29 / HARN-011 EditorialHarnessWorker runtime behavior", () => {
  it("exits cleanly without touching queue, gateway, or ledger when kill switch is disabled", async () => {
    const { runner, gateway, ledger } = makeShadowRunner();
    const queue: EditorialHarnessWorkQueuePort = { listPendingObservations: vi.fn(async () => [workItem(1)]) };
    const lease: EditorialHarnessLeasePort = {
      runWithLease: vi.fn(async (input) => ({ acquired: true, reason: "ok" as const, result: await input.task() })),
    };

    const worker = new EditorialHarnessWorker(runner, queue, lease, () => validConfig({ enabled: false }));
    const result = await worker.runCycle();

    expect(result).toEqual({
      status: "disabled",
      processedRuns: 0,
      processedPipelineRunIds: [],
      skippedReason: "kill_switch_disabled",
    });
    expect(queue.listPendingObservations).not.toHaveBeenCalled();
    expect(lease.runWithLease).not.toHaveBeenCalled();
    expect(gateway.executeTask).not.toHaveBeenCalled();
    expect(ledger.startRun).not.toHaveBeenCalled();
  });

  it("skips cleanly when another worker replica holds the MongoDB runtime lease", async () => {
    const { runner, gateway, ledger } = makeShadowRunner();
    const queue: EditorialHarnessWorkQueuePort = { listPendingObservations: vi.fn(async () => [workItem(1)]) };
    const lease: EditorialHarnessLeasePort = {
      runWithLease: vi.fn(async () => ({ acquired: false, reason: "lease_not_acquired" as const, result: null })),
    };

    const worker = new EditorialHarnessWorker(runner, queue, lease, () => validConfig());
    const result = await worker.runCycle();

    expect(result).toEqual({
      status: "skipped",
      processedRuns: 0,
      processedPipelineRunIds: [],
      skippedReason: "lease_not_acquired",
    });
    expect(queue.listPendingObservations).not.toHaveBeenCalled();
    expect(gateway.executeTask).not.toHaveBeenCalled();
    expect(ledger.startRun).not.toHaveBeenCalled();
  });

  it("processes pending observations under lease and remains idempotent across re-runs", async () => {
    const { runner, gateway, ledger } = makeShadowRunner();
    const observed = new Set<string>();
    const items = [workItem(1), workItem(2)];
    ledger.startRun.mockImplementation(async (input: { pipelineRunId?: string | null }) => {
      if (input.pipelineRunId) observed.add(input.pipelineRunId);
      return { id: `run-${observed.size}`, startedAt: new Date() };
    });

    const queue: EditorialHarnessWorkQueuePort = {
      listPendingObservations: vi.fn(async (limit: number) =>
        items.filter((item) => !observed.has(item.pipelineRunId)).slice(0, limit),
      ),
    };
    const lease: EditorialHarnessLeasePort = {
      runWithLease: vi.fn(async (input) => ({ acquired: true, reason: "ok" as const, result: await input.task() })),
    };

    const worker = new EditorialHarnessWorker(runner, queue, lease, () => validConfig({ batchSize: 2 }));
    const first = await worker.runCycle();
    const second = await worker.runCycle();

    expect(first).toEqual({
      status: "completed",
      processedRuns: 2,
      processedPipelineRunIds: ["pipeline-run-1", "pipeline-run-2"],
      skippedReason: null,
    });
    expect(second).toEqual({
      status: "idle",
      processedRuns: 0,
      processedPipelineRunIds: [],
      skippedReason: "no_pending_observations",
    });
    expect(gateway.executeTask).toHaveBeenCalledTimes(2);
    expect(ledger.startRun).toHaveBeenCalledTimes(2);
  });

  it("exposes health and readiness transitions across start and graceful stop", async () => {
    const { runner } = makeShadowRunner();
    const queue: EditorialHarnessWorkQueuePort = { listPendingObservations: vi.fn(async () => []) };
    const lease: EditorialHarnessLeasePort = {
      runWithLease: vi.fn(async (input) => ({ acquired: true, reason: "ok" as const, result: await input.task() })),
    };

    const worker = new EditorialHarnessWorker(runner, queue, lease, () => validConfig({ pollIntervalMs: 60_000 }));
    expect(worker.getHealthSnapshot().ready).toBe(false);

    await worker.start();
    expect(worker.getHealthSnapshot().ready).toBe(true);
    expect(worker.getHealthSnapshot().running).toBe(true);

    await worker.stop();
    expect(worker.getHealthSnapshot().ready).toBe(false);
    expect(worker.getHealthSnapshot().running).toBe(false);
  });

  it("serves /health, /ready (503 before start, 200 when ready), and 404 via startWorkerHealthServer", async () => {
    let ready = false;
    const handle = await startWorkerHealthServer({
      host: "127.0.0.1",
      port: 0,
      getHealth: () => ({
        workerId: "test-worker-1",
        running: ready,
        ready,
        cyclesCompleted: 0,
        lastCycleStatus: null,
        lastCycleAt: null,
      }),
    });
    try {
      const base = `http://${handle.host}:${handle.port}`;
      const healthRes = await fetch(`${base}/health`);
      expect(healthRes.status).toBe(200);
      expect((await healthRes.json()).ok).toBe(true);

      const notReadyRes = await fetch(`${base}/ready`);
      expect(notReadyRes.status).toBe(503);

      ready = true;
      const readyRes = await fetch(`${base}/ready`);
      expect(readyRes.status).toBe(200);
      expect((await readyRes.json()).ok).toBe(true);

      const missingRes = await fetch(`${base}/unknown`);
      expect(missingRes.status).toBe(404);
    } finally {
      await handle.close();
    }
  });
});

describe("DEN-29 / HARN-011 Kubernetes dedicated worker overlay contract", () => {
  it("provides all required manifests layered on the MongoDB HA replica-set overlay", () => {
    const expectedFiles = [
      "kustomization.yaml",
      "service-account.yaml",
      "config-map.yaml",
      "deployment.yaml",
      "hpa.yaml",
      "pod-disruption-budget.yaml",
      "network-policy.yaml",
    ];
    for (const file of expectedFiles) {
      expect(existsSync(path.join(overlayDir, file)), `${file} must exist`).toBe(true);
    }

    const kustomization = YAML.parse(readFileSync(path.join(overlayDir, "kustomization.yaml"), "utf8"));
    expect(kustomization.resources).toContain("../local-mongo-ha");
    for (const file of expectedFiles.slice(1)) {
      expect(kustomization.resources).toContain(file);
    }
  });

  it("hardens Deployment, ServiceAccount, HPA, PDB, ConfigMap, and default-deny NetworkPolicy", () => {
    const sa = YAML.parse(readFileSync(path.join(overlayDir, "service-account.yaml"), "utf8"));
    expect(sa.kind).toBe("ServiceAccount");
    expect(sa.metadata.name).toBe("editorial-harness-worker");
    expect(sa.automountServiceAccountToken).toBe(false);

    const cm = YAML.parse(readFileSync(path.join(overlayDir, "config-map.yaml"), "utf8"));
    expect(cm.data.MONGODB_REQUIRE_REPLICA_SET).toBe("true");
    expect(cm.data.MONGODB_REQUIRE_HA).toBe("true");
    expect(cm.data.AI_HARNESS_WORKER_ENABLED).toBe("true");
    expect(cm.data.AI_HARNESS_WORKER_CAPACITY_APPROVED).toBe("true");
    expect(cm.data.AI_HARNESS_WORKER_OWNER_APPROVED).toBe("true");
    expect(cm.data.AI_HARNESS_WORKER_HEALTH_HOST).toBe("0.0.0.0");

    const deployment = YAML.parse(readFileSync(path.join(overlayDir, "deployment.yaml"), "utf8"));
    expect(deployment.kind).toBe("Deployment");
    expect(deployment.metadata.name).toBe("editorial-harness-worker");
    expect(deployment.spec.template.spec.serviceAccountName).toBe("editorial-harness-worker");
    expect(deployment.spec.template.spec.automountServiceAccountToken).toBe(false);
    expect(deployment.spec.template.spec.securityContext.seccompProfile.type).toBe("RuntimeDefault");
    const container = deployment.spec.template.spec.containers[0];
    expect(container.command).toEqual(["node", "dist/editorialHarnessWorker.js"]);
    expect(container.securityContext.readOnlyRootFilesystem).toBe(true);
    expect(container.securityContext.runAsNonRoot).toBe(true);
    expect(container.securityContext.allowPrivilegeEscalation).toBe(false);
    expect(container.securityContext.capabilities.drop).toContain("ALL");
    expect(container.readinessProbe.httpGet.path).toBe("/ready");
    expect(container.livenessProbe.httpGet.path).toBe("/health");

    const hpa = YAML.parse(readFileSync(path.join(overlayDir, "hpa.yaml"), "utf8"));
    expect(hpa.kind).toBe("HorizontalPodAutoscaler");
    expect(hpa.spec.scaleTargetRef.kind).toBe("Deployment");
    expect(hpa.spec.scaleTargetRef.name).toBe("editorial-harness-worker");
    expect(hpa.spec.minReplicas).toBeGreaterThanOrEqual(1);
    expect(hpa.spec.maxReplicas).toBeGreaterThan(hpa.spec.minReplicas);

    const pdb = YAML.parse(readFileSync(path.join(overlayDir, "pod-disruption-budget.yaml"), "utf8"));
    expect(pdb.kind).toBe("PodDisruptionBudget");
    expect(pdb.spec.selector.matchLabels["app.kubernetes.io/name"]).toBe("editorial-harness-worker");

    const netpol = YAML.parse(readFileSync(path.join(overlayDir, "network-policy.yaml"), "utf8"));
    expect(netpol.kind).toBe("NetworkPolicy");
    expect(netpol.spec.policyTypes).toEqual(["Ingress", "Egress"]);
    const egressTargets = netpol.spec.egress.flatMap((rule: any) =>
      (rule.to ?? []).map((t: any) => ({
        ipBlock: t.ipBlock,
        podLabels: t.podSelector?.matchLabels ?? {},
        nsLabels: t.namespaceSelector?.matchLabels ?? {},
        ports: (rule.ports ?? []).map((p: any) => p.port),
      })),
    );
    expect(egressTargets.some((t: any) => t.ipBlock !== undefined)).toBe(false);
    expect(egressTargets.some((t: any) => t.podLabels["k8s-app"] === "kube-dns" && t.ports.includes(53))).toBe(true);
    expect(egressTargets.some((t: any) => t.podLabels["app.kubernetes.io/name"] === "daily-ev-news-llm" && t.ports.includes(8081))).toBe(true);
    expect(egressTargets.some((t: any) => t.podLabels["app.kubernetes.io/name"] === "mongodb" && t.ports.includes(27017))).toBe(true);
    expect(egressTargets.some((t: any) => t.podLabels["app.kubernetes.io/name"] === "redpanda" && t.ports.includes(9092))).toBe(true);
    expect(egressTargets.some((t: any) => t.podLabels["app.kubernetes.io/name"] === "rabbitmq" && t.ports.includes(5672))).toBe(true);
  });
});
