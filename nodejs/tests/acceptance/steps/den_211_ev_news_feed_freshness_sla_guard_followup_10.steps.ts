import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  FreshnessSlaRecoveryError,
  FreshnessSlaRecoveryGuard,
  InMemoryFreshnessSuppressionAuditStore,
  type FreshnessDigestRequest,
  type FreshnessSlaRecoveryConfig,
  type FreshnessSlaRecoveryResult,
} from "../../../src/services/freshnessSlaRecoveryGuard.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den211State = {
  nowMs: number;
  config: FreshnessSlaRecoveryConfig;
  store: InMemoryFreshnessSuppressionAuditStore;
  guard: FreshnessSlaRecoveryGuard;
  retrySleepsMs: number[];
  candidateDigest: FreshnessDigestRequest | null;
  lastResult: FreshnessSlaRecoveryResult | null;
  replayResult: FreshnessSlaRecoveryResult | null;
  probeResult: FreshnessSlaRecoveryResult | null;
  exhaustedError: FreshnessSlaRecoveryError | null;
  malformedError: FreshnessSlaRecoveryError | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den211State>();

function createGuardState(
  configOverrides: Partial<FreshnessSlaRecoveryConfig> = {},
): Den211State {
  const nowMs = Date.parse("2027-01-02T18:00:00.000Z");
  const config: FreshnessSlaRecoveryConfig = {
    slaHours: 24,
    maxFutureSkewMinutes: 15,
    maxArticlesPerDigest: 50,
    maxRetries: 3,
    retryBaseMs: 25,
    retryMaxMs: 250,
    circuitFailureThreshold: 3,
    circuitCooldownMs: 30_000,
    ...configOverrides,
  };
  const store = new InMemoryFreshnessSuppressionAuditStore();
  const retrySleepsMs: number[] = [];
  const state: Den211State = {
    nowMs,
    config,
    store,
    guard: null as unknown as FreshnessSlaRecoveryGuard,
    retrySleepsMs,
    candidateDigest: null,
    lastResult: null,
    replayResult: null,
    probeResult: null,
    exhaustedError: null,
    malformedError: null,
  };
  state.guard = new FreshnessSlaRecoveryGuard(store, config, {
    now: () => new Date(state.nowMs),
    sleep: async (ms: number) => {
      state.retrySleepsMs.push(ms);
    },
  });
  return state;
}

function getState(world: DenAcceptanceWorld): Den211State {
  const existing = states.get(world);
  if (existing) return existing;
  const created = createGuardState();
  states.set(world, created);
  return created;
}

function buildMixedDigest(idempotencyKey: string, evaluatedAt: string): FreshnessDigestRequest {
  return {
    digestId: "ev-digest-2027-01-02",
    idempotencyKey,
    evaluatedAt,
    articles: [
      {
        articleId: "art-fresh-1",
        sourceId: "src-electrek",
        title: "Solid-state EV battery pilot line reaches 400 Wh/kg milestone",
        url: "https://example.com/ev/solid-state-pilot-400",
        publishedAt: "2027-01-02T14:00:00.000Z",
      },
      {
        articleId: "art-fresh-2",
        sourceId: "src-insideevs",
        title: "European 350 kW charging corridor expands across twelve highways",
        url: "https://example.com/ev/350kw-corridor-expansion",
        publishedAt: "2027-01-02T06:00:00.000Z",
      },
      {
        articleId: "art-stale-1",
        sourceId: "src-legacy-feed",
        title: "Last week charging tariff roundup republished without date update",
        url: "https://example.com/ev/stale-tariff-roundup",
        publishedAt: "2026-12-30T10:00:00.000Z",
      },
      {
        articleId: "art-missing-ts-1",
        sourceId: "src-broken-rss",
        title: "Undated EV fleet announcement missing publication timestamp",
        url: "https://example.com/ev/undated-fleet-item",
        publishedAt: null,
      },
    ],
  };
}

Given(
  "an EV news feed freshness SLA recovery guard configured with a {int} hour SLA window, max {int} retry attempts, and a circuit breaker threshold of {int}",
  function (slaHours: number, maxRetries: number, circuitFailureThreshold: number) {
    const state = createGuardState({
      slaHours,
      maxRetries,
      circuitFailureThreshold,
    });
    states.set(this as DenAcceptanceWorld, state);
  },
);

Given(
  "a candidate EV news digest containing 2 fresh articles and 2 stale or missing-timestamp articles",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    state.candidateDigest = buildMixedDigest(
      "digest-transient-recovery-2027-01-02",
      new Date(state.nowMs).toISOString(),
    );
  },
);

When(
  "the downstream suppression audit store suffers {int} transient failures before recovering on attempt {int}",
  async function (transientFailures: number, expectedAttempt: number) {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.candidateDigest, "candidate digest must be initialized");
    state.store.injectTransientFailures(transientFailures);
    state.lastResult = await state.guard.evaluateAndPersist(state.candidateDigest);
    assert.equal(state.lastResult.recovery.attempts, expectedAttempt);
  },
);

Then(
  "freshness SLA evaluation recovers atomically, admits the 2 fresh articles, suppresses the 2 stale or missing-timestamp articles, and records structured recovery and suppression audit telemetry",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.lastResult, "expected recovered result");
    assert.equal(state.lastResult.admittedArticles.length, 2);
    assert.equal(state.lastResult.suppressedArticles.length, 2);
    assert.deepEqual(
      state.lastResult.suppressedArticles.map((item) => item.reasonCode),
      ["STALE_ARTICLE", "MISSING_TIMESTAMP"],
    );
    assert.equal(state.lastResult.recovery.recoveredAfterTransientFailure, true);
    assert.equal(state.lastResult.recovery.attempts, 3);
    assert.equal(state.lastResult.recovery.circuitStateAfter, "closed");
    assert.deepEqual(state.retrySleepsMs, [25, 50]);
    assert.equal(state.store.listAuditRecords().length, 1);
  },
);

When(
  "the downstream suppression audit store fails continuously beyond the retry budget or receives a malformed digest with prototype pollution",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    const pollutedPayload = JSON.parse(
      '{"digestId":"ev-bad","idempotencyKey":"bad-1","evaluatedAt":"2027-01-02T18:00:00.000Z","articles":[{"articleId":"a1","sourceId":"s1","title":"Test","url":"https://example.com/a","publishedAt":"2027-01-02T17:00:00.000Z","__proto__":{"polluted":true}}]}',
    ) as FreshnessDigestRequest;
    try {
      await state.guard.evaluateAndPersist(pollutedPayload);
    } catch (error) {
      assert.ok(error instanceof FreshnessSlaRecoveryError);
      state.malformedError = error;
    }

    // Trigger consecutive exhausted downstream failures to trip the circuit breaker open
    state.store.injectTransientFailures(10);
    for (let i = 1; i <= state.config.circuitFailureThreshold; i += 1) {
      try {
        await state.guard.evaluateAndPersist(
          buildMixedDigest(`exhausted-idem-${i}`, new Date(state.nowMs).toISOString()),
        );
      } catch (error) {
        assert.ok(error instanceof FreshnessSlaRecoveryError);
        state.exhaustedError = error;
      }
    }
  },
);

Then(
  "freshness SLA evaluation fails closed with an explicit recovery error code, transitions the circuit breaker to open, and persists zero partial or corrupted suppression state",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.malformedError, "malformed request must fail closed");
    assert.equal(state.malformedError.code, "PROTOTYPE_POLLUTION");
    assert.ok(state.exhaustedError, "exhausted retries must fail closed");
    assert.equal(state.exhaustedError.code, "RECOVERY_EXHAUSTED");
    assert.equal(state.guard.getCircuitSnapshot().state, "open");
    assert.equal(state.store.listAuditRecords().length, 0);
    assert.ok(state.store.getRollbackCount() >= state.config.circuitFailureThreshold);
  },
);

Given(
  "an EV news feed freshness SLA recovery guard that already completed digest evaluation for idempotency key {string}",
  async function (idempotencyKey: string) {
    const state = createGuardState();
    states.set(this as DenAcceptanceWorld, state);
    state.candidateDigest = buildMixedDigest(idempotencyKey, new Date(state.nowMs).toISOString());
    state.lastResult = await state.guard.evaluateAndPersist(state.candidateDigest);
    assert.equal(state.lastResult.deduplicated, false);
    assert.equal(state.store.listAuditRecords().length, 1);
  },
);

When(
  "the same digest evaluation request is replayed after a simulated worker restart",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.candidateDigest);
    // Construct a fresh guard instance pointing to the same durable audit store
    const restartedGuard = new FreshnessSlaRecoveryGuard(state.store, state.config, {
      now: () => new Date(state.nowMs + 5_000),
      sleep: async () => undefined,
    });
    state.replayResult = await restartedGuard.evaluateAndPersist(state.candidateDigest);
  },
);

Then(
  "the guard returns the cached deterministic freshness decision with deduplicated flag true and zero duplicate audit writes",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.lastResult && state.replayResult);
    assert.equal(state.replayResult.deduplicated, true);
    assert.deepEqual(state.replayResult.admittedArticles, state.lastResult.admittedArticles);
    assert.deepEqual(state.replayResult.suppressedArticles, state.lastResult.suppressedArticles);
    assert.equal(state.replayResult.requestFingerprint, state.lastResult.requestFingerprint);
    assert.equal(state.store.listAuditRecords().length, 1);
  },
);

Given(
  "an EV news feed freshness SLA recovery guard whose circuit breaker is open after consecutive downstream failures",
  async function () {
    const state = createGuardState({
      maxRetries: 1,
      circuitFailureThreshold: 2,
      circuitCooldownMs: 30_000,
    });
    states.set(this as DenAcceptanceWorld, state);
    state.store.injectTransientFailures(2);
    for (let i = 1; i <= 2; i += 1) {
      await assert.rejects(
        () =>
          state.guard.evaluateAndPersist(
            buildMixedDigest(`trip-cb-${i}`, new Date(state.nowMs).toISOString()),
          ),
        (err: unknown) => err instanceof FreshnessSlaRecoveryError && err.code === "RECOVERY_EXHAUSTED",
      );
    }
    assert.equal(state.guard.getCircuitSnapshot().state, "open");
  },
);

When(
  "the recovery cooldown elapses and a healthy freshness SLA probe succeeds",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    state.nowMs += state.config.circuitCooldownMs + 1_000;
    state.probeResult = await state.guard.evaluateAndPersist(
      buildMixedDigest("half-open-probe-ok", new Date(state.nowMs).toISOString()),
    );
  },
);

Then(
  "the circuit breaker transitions from half-open back to closed and resumes atomic freshness SLA evaluation",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.probeResult);
    assert.equal(state.probeResult.recovery.circuitStateBefore, "half_open");
    assert.equal(state.probeResult.recovery.circuitStateAfter, "closed");
    assert.equal(state.guard.getCircuitSnapshot().state, "closed");
    assert.equal(state.probeResult.admittedArticles.length, 2);
    assert.equal(state.probeResult.suppressedArticles.length, 2);
  },
);
