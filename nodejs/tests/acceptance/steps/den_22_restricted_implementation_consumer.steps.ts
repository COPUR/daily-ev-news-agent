import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  InMemoryRestrictedImplementationInbox,
  RestrictedImplementationConsumer,
  RestrictedImplementationError,
  SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY,
  SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC,
  type RestrictedImplementationOutcome,
  type RestrictedWorktreePort,
} from "../../../src/services/scraperImprovement/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den22State = {
  inbox: InMemoryRestrictedImplementationInbox | null;
  firstOutcome: RestrictedImplementationOutcome | null;
  replayOutcome: RestrictedImplementationOutcome | null;
  recoveredOutcome: RestrictedImplementationOutcome | null;
  unsafeRejected: boolean;
};

const states = new WeakMap<DenAcceptanceWorld, Den22State>();

function getState(world: DenAcceptanceWorld): Den22State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den22State = {
    inbox: null,
    firstOutcome: null,
    replayOutcome: null,
    recoveredOutcome: null,
    unsafeRejected: false,
  };
  states.set(world, created);
  return created;
}

function makeWorktree(touchedPaths: string[]): RestrictedWorktreePort {
  return {
    async createIsolatedWorktree({ worktreeId, baseCommitSha }) {
      return { worktreePath: `/tmp/isolated-bdd/${worktreeId}`, baseCommitSha };
    },
    async generateImmutablePatch({ worktreePath }) {
      return {
        artifactId: `patch-${worktreePath.split("/").pop()}`,
        diff: `diff --git a/${touchedPaths[0]} b/${touchedPaths[0]}\n+ok\n`,
        touchedPaths: [...touchedPaths],
        immutable: true,
      };
    },
    async runBoundedTests({ maxDurationMs, maxTestFiles }) {
      return { passed: true, executedFiles: 1, durationMs: 12, maxDurationMs, maxTestFiles };
    },
    async cleanupWorktree() {},
  };
}

Given("the restricted scraper improvement consumer is enabled with a durable inbox and isolated worktree adapter", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.inbox = new InMemoryRestrictedImplementationInbox();
});

When("it consumes a valid event once, replays the same event, recovers a stale crashed claim, and rejects a path outside approved targetAreas", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.inbox);
  const now = new Date("2026-12-16T17:10:00Z");
  const baseEvent = {
    eventId: "scraper-implementation-req-bdd",
    idempotencyKey: "scraper-improvement:prop-bdd:implementation:v1",
    topic: SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC,
    key: "prop-bdd",
    aggregateId: "prop-bdd",
    correlationId: "scraper-improvement:prop-bdd",
    occurredAt: "2026-12-16T17:00:00Z",
    payload: {
      proposalId: "prop-bdd",
      implementationRequestId: "req-bdd",
      changeType: "selector_fixture" as const,
      targetAreas: ["selector_fixture", "connector_tests"] as const,
      approvedBy: "owner",
      approvedAt: "2026-12-16T17:00:00Z",
      policyVersion: SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version,
    },
  };

  const consumer = new RestrictedImplementationConsumer(
    state.inbox,
    makeWorktree(["nodejs/tests/fixtures/s.html"]),
    () => now,
    { enabled: true },
  );
  state.firstOutcome = await consumer.consume(baseEvent);
  state.replayOutcome = await consumer.consume(baseEvent);

  const staleInbox = new InMemoryRestrictedImplementationInbox();
  await staleInbox.seedStaleRunningClaim({
    inboxKey: baseEvent.idempotencyKey,
    consumerId: "crashed-bdd",
    claimedAt: "2026-12-16T16:00:00Z",
  });
  const recoveryConsumer = new RestrictedImplementationConsumer(
    staleInbox,
    makeWorktree(["nodejs/tests/fixtures/s.html"]),
    () => now,
    { enabled: true, leaseTtlMs: 60_000 },
  );
  state.recoveredOutcome = await recoveryConsumer.consume(baseEvent);

  const unsafeConsumer = new RestrictedImplementationConsumer(
    new InMemoryRestrictedImplementationInbox(),
    makeWorktree(["nodejs/src/server.ts"]),
    () => now,
    { enabled: true },
  );
  try {
    await unsafeConsumer.consume(baseEvent);
  } catch (err) {
    state.unsafeRejected = err instanceof RestrictedImplementationError;
  }
});

Then("immutable patch evidence and bounded tests succeed without deployment authority and unsafe paths fail closed", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.firstOutcome);
  assert.ok(state.replayOutcome);
  assert.ok(state.recoveredOutcome);
  assert.equal(state.firstOutcome.status, "succeeded");
  assert.equal(state.firstOutcome.deploymentAuthority, false);
  assert.equal(state.firstOutcome.canDeploy, false);
  assert.equal(state.firstOutcome.patchArtifact.immutable, true);
  assert.equal(state.replayOutcome.deduplicated, true);
  assert.equal(state.recoveredOutcome.crashRecovered, true);
  assert.equal(state.unsafeRejected, true);
});
