import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import { EDITORIAL_RECOMMENDATION_TASK_ID } from "../../../src/services/editorialHarness/contracts.js";
import type { EditorialHarnessLedgerPort } from "../../../src/services/editorialHarness/ports.js";
import {
  EditorialHarnessSecretError,
  ScopedSecretLeaseManager,
  type ScopedSecretLease,
} from "../../../src/services/editorialHarness/secretStore.js";
import { EditorialShadowRunner } from "../../../src/services/editorialHarness/shadowRunner.js";
import { InMemoryHarnessSecretStoreAdapter } from "../../../src/infrastructure/security/harnessSecretStore.js";
import type { LlmGatewayPort, LlmGatewayProvider, LlmGatewayTaskRequest, LlmGatewayTaskResponse } from "../../../src/services/llmGateway/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den30WorldState = {
  provider: LlmGatewayProvider;
  nowMs: number;
  store: InMemoryHarnessSecretStoreAdapter | null;
  manager: ScopedSecretLeaseManager | null;
  gatewayCalls: LlmGatewayTaskRequest[];
  ledgerStarts: Array<Record<string, unknown>>;
  lastError: unknown;
  firstLease: ScopedSecretLease | null;
  secondLease: ScopedSecretLease | null;
  refreshedLease: ScopedSecretLease | null;
  broadEnvKey: string;
  managedSecretValue: string;
};

const states = new WeakMap<DenAcceptanceWorld, Den30WorldState>();

function getState(world: DenAcceptanceWorld): Den30WorldState {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den30WorldState = {
    provider: "openai",
    nowMs: Date.parse("2026-12-31T12:00:00.000Z"),
    store: null,
    manager: null,
    gatewayCalls: [],
    ledgerStarts: [],
    lastError: null,
    firstLease: null,
    secondLease: null,
    refreshedLease: null,
    broadEnvKey: "broad-env-should-never-be-used",
    managedSecretValue: "scoped-managed-ephemeral-token-v1",
  };
  states.set(world, created);
  return created;
}

function makeGateway(state: Den30WorldState): Pick<LlmGatewayPort, "executeTask"> {
  return {
    async executeTask(request: LlmGatewayTaskRequest): Promise<LlmGatewayTaskResponse> {
      state.gatewayCalls.push(request);
      const userContent = String(request.messages[1]?.content || "");
      const summary = String(userContent.match(/Summary: ([^\n]+)/)?.[1] || "Summary");
      const url = String(userContent.match(/Source URL: (https?:\/\/\S+)/)?.[1] || "https://example.com/1");
      return {
        provider: request.provider,
        endpointUrl: "http://llm.internal",
        model: request.model || "editorial-test-model",
        durationMs: 11,
        request: {},
        response: {},
        content: JSON.stringify({
          decision: "review",
          headline: "Scoped secret observation",
          summary: "The supplied source supports a review recommendation.",
          rationale: "Validated under scoped secret store.",
          evidenceQuotes: [summary],
          citedSourceUrls: [url],
          confidence: 0.88,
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
}

function makeLedger(state: Den30WorldState): EditorialHarnessLedgerPort {
  return {
    async startRun(input) {
      state.ledgerStarts.push(input as unknown as Record<string, unknown>);
      return { id: "harness-run-den30", startedAt: new Date(state.nowMs) };
    },
    async appendStep() {},
    async completeRun() {},
    async failRun() {},
    async recordEvaluation() {},
  };
}

Given(
  "an editorial harness worker configured with a managed secret store for provider {string}",
  function (providerRaw: string) {
    const state = getState(this as DenAcceptanceWorld);
    state.provider = providerRaw as LlmGatewayProvider;
    state.nowMs = Date.parse("2026-12-31T12:00:00.000Z");
    state.gatewayCalls = [];
    state.ledgerStarts = [];
    state.lastError = null;
    state.firstLease = null;
    state.secondLease = null;
    state.refreshedLease = null;

    state.store = new InMemoryHarnessSecretStoreAdapter({
      now: () => state.nowMs,
      secretsByScope: {
        [`llm:${state.provider}`]: state.managedSecretValue,
      },
    });
    state.manager = new ScopedSecretLeaseManager(state.store, {
      workerId: "editorial-harness-worker",
      maxTtlSeconds: 900,
      defaultTtlSeconds: 300,
      refreshSkewMs: 5_000,
      now: () => state.nowMs,
    });
  },
);

When("the worker observes an approved article in shadow mode", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.manager, "secret manager must be initialized");
  const runner = new EditorialShadowRunner(
    makeGateway(state),
    makeLedger(state),
    () => ({
      mode: "observe",
      provider: state.provider,
      model: "gpt-4o-mini",
      timeoutMs: 2_000,
      maxArticles: 1,
      circuitFailureThreshold: 3,
      circuitCooldownMs: 60_000,
      secretStoreMode: "memory",
      secretTtlSeconds: 300,
    }),
    state.manager,
  );

  await runner.observe({
    pipelineRunId: "pipeline-den30-1",
    articles: [
      {
        articleId: "000000000000000000000030",
        title: "EV battery plant scales production",
        summary: "EV battery plant scales production to 40 GWh annually.",
        fallbackText: null,
        url: "https://example.com/ev/battery-40gwh",
        topic: "BATTERY",
        language: "en",
      },
    ],
  });
});

Then(
  "the LLM gateway receives the scoped short-lived secret instead of broad environment injection",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.equal(state.gatewayCalls.length, 1);
    assert.equal(state.gatewayCalls[0]?.apiKey, state.managedSecretValue);
    assert.notEqual(state.gatewayCalls[0]?.apiKey, state.broadEnvKey);
  },
);

Then("the harness ledger records only redacted lease metadata with zero secret values", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.ledgerStarts.length, 1);
  const serialized = JSON.stringify(state.ledgerStarts[0]);
  assert.equal(serialized.includes(state.managedSecretValue), false);
  const metadata = state.ledgerStarts[0]?.metadata as Record<string, unknown>;
  assert.equal(metadata.secretScope, `llm:${state.provider}`);
  assert.equal(typeof metadata.secretLeaseId, "string");
  assert.ok(String(metadata.secretLeaseId).length > 0);
});

When(
  "a secret lease is requested with an unauthorized scope {string} or excessive TTL {int} seconds",
  async function (unauthorizedScope: string, excessiveTtl: number) {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.manager, "secret manager must be initialized");
    try {
      await state.manager.acquireForTask({
        taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
        provider: state.provider,
        scope: unauthorizedScope as never,
        correlationId: "corr-bad-scope",
        ttlSeconds: 120,
      });
      assert.fail("Expected unauthorized scope to be rejected");
    } catch (error) {
      state.lastError = error;
    }

    await assert.rejects(
      () =>
        state.manager!.acquireForTask({
          taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
          provider: state.provider,
          scope: `llm:${state.provider}` as never,
          correlationId: "corr-bad-ttl",
          ttlSeconds: excessiveTtl,
        }),
      EditorialHarnessSecretError,
    );
  },
);

Then(
  "the request is rejected with an explicit secret-store policy error and no lease is cached",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.lastError instanceof EditorialHarnessSecretError);
    assert.equal(state.manager?.activeLeaseCount(), 0);
    assert.equal(state.store?.issuedLeaseCount(), 0);
  },
);

When("the managed secret store is unavailable during shadow observation", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.store && state.manager);
  state.gatewayCalls = [];
  state.store.setAvailable(false);

  const runner = new EditorialShadowRunner(
    makeGateway(state),
    makeLedger(state),
    () => ({
      mode: "observe",
      provider: state.provider,
      model: "gpt-4o-mini",
      timeoutMs: 2_000,
      maxArticles: 1,
      circuitFailureThreshold: 3,
      circuitCooldownMs: 60_000,
      secretStoreMode: "memory",
      secretTtlSeconds: 300,
    }),
    state.manager,
  );

  await runner.observe({
    pipelineRunId: "pipeline-den30-outage",
    articles: [
      {
        articleId: "000000000000000000000031",
        title: "Charging network adds 800V hubs",
        summary: "Charging network adds 800V hubs across major corridors.",
        fallbackText: null,
        url: "https://example.com/ev/800v-hubs",
        topic: "CHARGING",
        language: "en",
      },
    ],
  });
});

Then(
  "the worker fails closed without falling back to broad environment credentials",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.equal(state.gatewayCalls.length, 0);
  },
);

When("the worker acquires a scoped secret twice within the active lease TTL", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.manager);
  state.firstLease = await state.manager.acquireForTask({
    taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
    provider: state.provider,
    correlationId: "corr-idem-1",
    ttlSeconds: 120,
  });
  state.nowMs += 30_000;
  state.secondLease = await state.manager.acquireForTask({
    taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
    provider: state.provider,
    correlationId: "corr-idem-2",
    ttlSeconds: 120,
  });
});

Then(
  "the managed secret store is called once and both calls receive the same active lease",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.firstLease && state.secondLease);
    assert.equal(state.store?.issuedLeaseCount(), 1);
    assert.equal(state.firstLease.leaseId, state.secondLease.leaseId);
  },
);

When("the lease expires or is revoked and the worker runs again", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.manager);
  state.nowMs += 120_000;
  state.refreshedLease = await state.manager.acquireForTask({
    taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
    provider: state.provider,
    correlationId: "corr-idem-3",
    ttlSeconds: 120,
  });
});

Then("a fresh short-lived lease is issued cleanly", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.firstLease && state.refreshedLease);
  assert.equal(state.store?.issuedLeaseCount(), 2);
  assert.notEqual(state.refreshedLease.leaseId, state.firstLease.leaseId);
});
