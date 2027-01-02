import { describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import {
  InMemoryRestrictedImplementationInbox,
  RESTRICTED_CONSUMER_IO_BUDGETS,
  RestrictedImplementationConsumer,
  RestrictedImplementationError,
  SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY,
  SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC,
  type RestrictedImplementationTelemetryEvent,
  type RestrictedWorktreePort,
} from "../src/services/scraperImprovement/index.js";

function validEvent(overrides: Record<string, unknown> = {}) {
  return {
    eventId: "scraper-implementation-req-1",
    idempotencyKey: "scraper-improvement:prop-1:implementation:v1",
    topic: SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC,
    key: "prop-1",
    aggregateId: "prop-1",
    correlationId: "scraper-improvement:prop-1",
    occurredAt: "2026-12-16T17:00:00.000Z",
    payload: {
      proposalId: "prop-1",
      implementationRequestId: "req-1",
      changeType: "selector_fixture" as const,
      targetAreas: ["selector_fixture", "connector_tests"] as const,
      approvedBy: "owner",
      approvedAt: "2026-12-16T17:00:00.000Z",
      policyVersion: SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version,
    },
    ...overrides,
  };
}

function createFakeWorktree(options: { touchedPaths?: string[]; failTest?: boolean } = {}): {
  port: RestrictedWorktreePort;
  cleaned: string[];
} {
  const cleaned: string[] = [];
  const touched = options.touchedPaths ?? ["nodejs/tests/fixtures/avia.html", "nodejs/tests/avia.test.ts"];
  return {
    cleaned,
    port: {
      async createIsolatedWorktree({ worktreeId, baseCommitSha }) {
        return {
          worktreePath: `/tmp/isolated-wt/${worktreeId}`,
          baseCommitSha,
        };
      },
      async generateImmutablePatch({ worktreePath }) {
        const diff = `diff --git a/${touched[0]} b/${touched[0]}\n+fixed\n`;
        return {
          artifactId: `patch-${worktreePath.split("/").pop()}`,
          diff,
          touchedPaths: [...touched],
          immutable: true,
        };
      },
      async runBoundedTests({ maxDurationMs, maxTestFiles }) {
        if (options.failTest) {
          return { passed: false, executedFiles: 1, durationMs: 50, maxDurationMs, maxTestFiles };
        }
        return { passed: true, executedFiles: 2, durationMs: 42, maxDurationMs, maxTestFiles };
      },
      async cleanupWorktree(worktreePath) {
        cleaned.push(worktreePath);
      },
    },
  };
}

describe("DEN-22 Restricted consumer for scraper.improvement.implementation.requested.v1", () => {
  it("fails closed when SCRAPER_IMPROVEMENT_CONSUMER_ENABLED is unset or non-true", async () => {
    expect(env.SCRAPER_IMPROVEMENT_CONSUMER_ENABLED).toBe(false);
    const inbox = new InMemoryRestrictedImplementationInbox();
    const { port } = createFakeWorktree();
    const consumer = new RestrictedImplementationConsumer(inbox, port, () => new Date("2026-12-16T17:05:00Z"));

    await expect(consumer.consume(validEvent())).rejects.toMatchObject({
      code: "consumer_disabled",
      statusCode: 503,
    });
  });

  it("claims durable inbox, builds immutable SHA-256 patch in isolated worktree, runs bounded tests, records audit with zero deploy authority, and deduplicates replays", async () => {
    const inbox = new InMemoryRestrictedImplementationInbox();
    const { port, cleaned } = createFakeWorktree();
    const telemetry: RestrictedImplementationTelemetryEvent[] = [];
    const consumer = new RestrictedImplementationConsumer(
      inbox,
      port,
      () => new Date("2026-12-16T17:05:00Z"),
      { enabled: true, consumerId: "worker-1", telemetry: (ev) => telemetry.push(ev) },
    );

    const first = await consumer.consume(validEvent());
    expect(first.status).toBe("succeeded");
    expect(first.deduplicated).toBe(false);
    expect(first.crashRecovered).toBe(false);
    expect(first.deploymentAuthority).toBe(false);
    expect(first.canDeploy).toBe(false);
    expect(first.patchArtifact.immutable).toBe(true);
    expect(first.patchArtifact.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(first.auditEvidence.boundedTests.passed).toBe(true);
    expect(cleaned).toHaveLength(1);
    expect(telemetry.some((t) => t.ok && t.ioReads <= RESTRICTED_CONSUMER_IO_BUDGETS.consume.maxReads)).toBe(true);

    const replay = await consumer.consume(validEvent());
    expect(replay.deduplicated).toBe(true);
    expect(replay.patchArtifact.sha256).toBe(first.patchArtifact.sha256);
    expect(cleaned).toHaveLength(1);
  });

  it("recovers crashed stale inbox claims and rejects disallowed paths or deployment authority escalation", async () => {
    let nowMs = Date.parse("2026-12-16T17:00:00Z");
    const inbox = new InMemoryRestrictedImplementationInbox();
    await inbox.seedStaleRunningClaim({
      inboxKey: "scraper-improvement:prop-1:implementation:v1",
      consumerId: "crashed-worker",
      claimedAt: new Date(nowMs - 600_000).toISOString(),
    });

    const { port } = createFakeWorktree();
    const consumer = new RestrictedImplementationConsumer(
      inbox,
      port,
      () => new Date(nowMs),
      { enabled: true, leaseTtlMs: 60_000 },
    );

    const recovered = await consumer.consume(validEvent());
    expect(recovered.crashRecovered).toBe(true);
    expect(recovered.status).toBe("succeeded");

    const { port: unsafePort, cleaned: unsafeCleaned } = createFakeWorktree({
      touchedPaths: [".github/workflows/ci.yml"],
    });
    const guardedConsumer = new RestrictedImplementationConsumer(
      new InMemoryRestrictedImplementationInbox(),
      unsafePort,
      () => new Date(nowMs),
      { enabled: true },
    );

    await expect(guardedConsumer.consume(validEvent())).rejects.toBeInstanceOf(RestrictedImplementationError);
    expect(unsafeCleaned).toHaveLength(1);
  });
});
