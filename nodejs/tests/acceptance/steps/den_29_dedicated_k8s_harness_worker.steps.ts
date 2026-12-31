import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import YAML from "yaml";
import type { LlmGatewayPort, LlmGatewayTaskRequest, LlmGatewayTaskResponse } from "../../../src/services/llmGateway/index.js";
import { EDITORIAL_RECOMMENDATION_TASK_ID } from "../../../src/services/editorialHarness/contracts.js";
import type {
  EditorialHarnessLeasePort,
  EditorialHarnessLedgerPort,
  EditorialHarnessWorkItem,
  EditorialHarnessWorkQueuePort,
} from "../../../src/services/editorialHarness/ports.js";
import { EditorialShadowRunner } from "../../../src/services/editorialHarness/shadowRunner.js";
import {
  EditorialHarnessWorker,
  EditorialHarnessWorkerConfigError,
  type EditorialHarnessWorkerConfig,
  type EditorialHarnessWorkerCycleResult,
} from "../../../src/services/editorialHarness/worker.js";

const REPOSITORY_ROOT = path.resolve(process.cwd(), "..");
const OVERLAY_DIR = path.join(REPOSITORY_ROOT, "k8s", "overlays", "editorial-harness-worker");

type Den29State = {
  config: EditorialHarnessWorkerConfig;
  pendingItems: EditorialHarnessWorkItem[];
  observedPipelineIds: Set<string>;
  leaseAcquisitions: number;
  queueReads: number;
  ledgerStarts: number;
  gatewayCalls: number;
  lastResult: EditorialHarnessWorkerCycleResult | null;
  lastError: unknown;
  manifests: Record<string, any>;
};

let state: Den29State;

function makeDefaultConfig(overrides: Partial<EditorialHarnessWorkerConfig> = {}): EditorialHarnessWorkerConfig {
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
    workerId: "editorial-harness-worker-0",
    healthHost: "0.0.0.0",
    healthPort: 8090,
    ...overrides,
  };
}

function resetState(configOverrides: Partial<EditorialHarnessWorkerConfig> = {}): void {
  state = {
    config: makeDefaultConfig(configOverrides),
    pendingItems: [],
    observedPipelineIds: new Set<string>(),
    leaseAcquisitions: 0,
    queueReads: 0,
    ledgerStarts: 0,
    gatewayCalls: 0,
    lastResult: null,
    lastError: null,
    manifests: {},
  };
}

function buildWorker(): EditorialHarnessWorker {
  const gateway: Pick<LlmGatewayPort, "executeTask"> = {
    async executeTask(request: LlmGatewayTaskRequest): Promise<LlmGatewayTaskResponse> {
      state.gatewayCalls += 1;
      const summary = String((request.messages[1]?.content || "").match(/Summary: ([^\n]+)/)?.[1] || "EV battery news");
      const url = String((request.messages[1]?.content || "").match(/Source URL: (https?:\/\/\S+)/)?.[1] || "https://example.com/1");
      return {
        provider: "local",
        endpointUrl: "http://daily-ev-news-llm:8081",
        model: "local-model",
        durationMs: 5,
        request: {},
        response: {},
        content: JSON.stringify({
          decision: "review",
          headline: "Dedicated worker shadow recommendation",
          summary: "The supplied source supports a review recommendation.",
          rationale: "Relevant EV industry update.",
          evidenceQuotes: [summary],
          citedSourceUrls: [url],
          confidence: 0.85,
        }),
        reasoning: null,
        task: {
          id: EDITORIAL_RECOMMENDATION_TASK_ID,
          toolMode: "none",
          allowedToolNames: [],
        },
      };
    },
  };

  const ledger: EditorialHarnessLedgerPort = {
    async startRun(input) {
      state.ledgerStarts += 1;
      if (input.pipelineRunId) state.observedPipelineIds.add(input.pipelineRunId);
      return { id: `harness-run-${state.ledgerStarts}`, startedAt: new Date() };
    },
    async appendStep() {},
    async completeRun() {},
    async failRun() {},
    async recordEvaluation() {},
  };

  const queue: EditorialHarnessWorkQueuePort = {
    async listPendingObservations(limit: number): Promise<EditorialHarnessWorkItem[]> {
      state.queueReads += 1;
      return state.pendingItems
        .filter((item) => !state.observedPipelineIds.has(item.pipelineRunId))
        .slice(0, limit);
    },
  };

  const lease: EditorialHarnessLeasePort = {
    async runWithLease(input) {
      state.leaseAcquisitions += 1;
      const result = await input.task();
      return { acquired: true, reason: "ok", result };
    },
  };

  const shadowRunner = new EditorialShadowRunner(gateway, ledger, () => ({
    mode: state.config.shadowMode,
    provider: "local",
    model: "local-model",
    timeoutMs: 5_000,
    maxArticles: 1,
    circuitFailureThreshold: 3,
    circuitCooldownMs: 60_000,
  }));

  return new EditorialHarnessWorker(shadowRunner, queue, lease, () => state.config);
}

Given(
  "a validated editorial harness worker configuration with capacity approval, owner approval, and MongoDB replica-set enforcement",
  () => {
    resetState();
  },
);

Given("pending ranked pipeline observations waiting for editorial harness shadow processing", () => {
  state.pendingItems = [
    {
      pipelineRunId: "pipeline-run-den29-1",
      articles: [
        {
          articleId: "000000000000000000000011",
          title: "Solid-state EV battery pilot starts in Europe",
          summary: "Automakers launched a solid-state EV battery pilot line.",
          fallbackText: "Automakers launched a solid-state EV battery pilot line.",
          url: "https://example.com/ev-pilot-1",
          topic: "EV",
          language: "en",
        },
      ],
    },
  ];
});

When("the dedicated editorial harness worker executes a leased processing cycle", async () => {
  const worker = buildWorker();
  state.lastError = null;
  try {
    state.lastResult = await worker.runCycle();
  } catch (error) {
    state.lastError = error;
  }
});

Then("the worker acquires the MongoDB runtime lease and records redacted shadow observations once per pipeline run", () => {
  assert.equal(state.lastError, null);
  assert.equal(state.leaseAcquisitions, 1);
  assert.equal(state.ledgerStarts, 1);
  assert.equal(state.lastResult?.status, "completed");
  assert.equal(state.lastResult?.processedRuns, 1);
  assert.deepEqual(state.lastResult?.processedPipelineRunIds, ["pipeline-run-den29-1"]);
});

When("the same processing cycle runs again for already-observed pipeline runs", async () => {
  const worker = buildWorker();
  state.lastResult = await worker.runCycle();
});

Then("no duplicate harness run is created and the result remains idempotent", () => {
  assert.equal(state.ledgerStarts, 1);
  assert.equal(state.gatewayCalls, 1);
  assert.equal(state.lastResult?.status, "idle");
  assert.equal(state.lastResult?.processedRuns, 0);
});

Given("an editorial harness worker configuration missing capacity approval or replica-set enforcement", () => {
  resetState({ capacityApproved: false, replicaSetRequired: false });
});

When("the dedicated editorial harness worker attempts to execute a cycle", async () => {
  const worker = buildWorker();
  state.lastError = null;
  state.lastResult = null;
  try {
    state.lastResult = await worker.runCycle();
  } catch (error) {
    state.lastError = error;
  }
});

Then("execution fails closed with a configuration error and zero queue reads or ledger writes occur", () => {
  assert.ok(state.lastError instanceof EditorialHarnessWorkerConfigError);
  assert.equal(state.queueReads, 0);
  assert.equal(state.ledgerStarts, 0);
  assert.equal(state.gatewayCalls, 0);
});

Given("a dedicated editorial harness worker with the runtime kill switch disabled", () => {
  resetState({ enabled: false, shadowMode: "disabled" });
});

When("the worker executes a cycle", async () => {
  const worker = buildWorker();
  state.lastResult = await worker.runCycle();
});

Then("it exits cleanly with disabled status and zero model or ledger mutations", () => {
  assert.equal(state.lastResult?.status, "disabled");
  assert.equal(state.lastResult?.processedRuns, 0);
  assert.equal(state.queueReads, 0);
  assert.equal(state.ledgerStarts, 0);
  assert.equal(state.gatewayCalls, 0);
});

Given("the Kubernetes kustomize overlay for editorial-harness-worker", () => {
  resetState();
});

When("the rendered manifests are validated against HARN-011 isolation rules", () => {
  const files = [
    "kustomization.yaml",
    "service-account.yaml",
    "config-map.yaml",
    "deployment.yaml",
    "hpa.yaml",
    "pod-disruption-budget.yaml",
    "network-policy.yaml",
  ];
  for (const file of files) {
    const fullPath = path.join(OVERLAY_DIR, file);
    assert.ok(existsSync(fullPath), `Missing manifest: ${fullPath}`);
    state.manifests[file] = YAML.parse(readFileSync(fullPath, "utf8"));
  }
});

Then(
  "the worker deploys separately on the MongoDB HA replica-set overlay with HPA, non-root read-only filesystem, distinct ServiceAccount without token mount, and strict egress allowlist only",
  () => {
    assert.ok(state.manifests["kustomization.yaml"].resources.includes("../local-mongo-ha"));
    assert.equal(state.manifests["service-account.yaml"].metadata.name, "editorial-harness-worker");
    assert.equal(state.manifests["service-account.yaml"].automountServiceAccountToken, false);

    const deployment = state.manifests["deployment.yaml"];
    assert.equal(deployment.kind, "Deployment");
    assert.equal(deployment.spec.template.spec.serviceAccountName, "editorial-harness-worker");
    assert.equal(deployment.spec.template.spec.automountServiceAccountToken, false);
    const container = deployment.spec.template.spec.containers[0];
    assert.equal(container.securityContext.readOnlyRootFilesystem, true);
    assert.equal(container.securityContext.runAsNonRoot, true);
    assert.equal(container.securityContext.allowPrivilegeEscalation, false);

    const hpa = state.manifests["hpa.yaml"];
    assert.equal(hpa.kind, "HorizontalPodAutoscaler");
    assert.equal(hpa.spec.scaleTargetRef.name, "editorial-harness-worker");
    assert.ok(hpa.spec.maxReplicas > hpa.spec.minReplicas);

    const netpol = state.manifests["network-policy.yaml"];
    assert.equal(netpol.kind, "NetworkPolicy");
    for (const rule of netpol.spec.egress) {
      for (const to of rule.to ?? []) {
        assert.equal(to.ipBlock, undefined, "Worker network policy must not allow broad ipBlock egress");
      }
    }
  },
);
