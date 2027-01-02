import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertExternalConsumerAdmission,
  EVENT_CONTRACT_REGISTRY,
  EVENT_ENVELOPE_VERSION_MODES,
  EventEnvelopeContractError,
  getEventContract,
  listEventContracts,
  resolveEnvelopeOverlapStatus,
  translateLegacyEventEnvelope,
} from "../src/services/eventing/contractRegistry.js";
import {
  createCanonicalEventEnvelope,
  serializeEnvelopeForWire,
} from "../src/services/eventing/envelope.js";
import { CatalogEventBrokerPublisher } from "../src/services/catalog/brokerPublisher.js";
import { InMemoryKafkaLikeEventBus } from "../src/services/cpoPricingEngine/eventBus.js";
import { InMemoryDedupEventBus } from "../src/services/dedupEngine/eventBus.js";
import { buildShortsCloudEvent } from "../src/services/shortsPublishing/domain.js";
import { buildEngagementCloudEvent } from "../src/services/engagementAnalytics/domain.js";
import {
  buildSelfOptimisationOutboxEvent,
  cloneSafePromptTemplates,
  DEFAULT_TREND_WEIGHTS,
  mergeTrendWeights,
  SelfOptimisationError,
  validateCreateExperimentCommand,
  validateMetricSamples,
} from "../src/services/selfOptimisation/domain.js";
import {
  InMemoryRestrictedImplementationInbox,
  RestrictedImplementationConsumer,
  RestrictedImplementationError,
  SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY,
  SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC,
  type RestrictedWorktreePort,
} from "../src/services/scraperImprovement/index.js";
import {
  requestDedupRunFromContentApplication,
  runContentEnrichmentApplication,
  runContentNormalizationApplication,
  transitionArticleStatus,
} from "../src/services/content/application.js";
import { ArticleStatus, Topic } from "../src/domain/persistence.js";
import {
  createMongoShortsPublishingDeps,
  MongoShortsOutboxStore,
  MongoShortsPublishIdempotencyStore,
} from "../src/infrastructure/mongodb/shortsPublishingRepository.js";
import { eventOutboxRepository, EventOutboxDispatcher, EventOutboxRepository } from "../src/services/eventing/outbox.js";
import { DedupRunModel, EventOutboxModel } from "../src/infrastructure/mongodb/models.js";
import { DedupEngineMongoRepository } from "../src/services/dedupEngine/repository.js";
import { DedupEngineService } from "../src/services/dedupEngine/service.js";
import type { DedupArticleGateway } from "../src/services/dedupEngine/ports.js";
import { env } from "../src/config/env.js";
import type { EventBrokerMessage, EventBrokerPublisher, EventBrokerRoutingDecision } from "../src/services/eventing/broker.js";

type CompatibilityFixtureCorpus = {
  fixtureSchemaVersion: number;
  adr: string;
  backlogId: string;
  legacyTranslationCases: Array<{
    id: string;
    producer: string;
    expectedLegacySemantics: "schema_version" | "aggregate_version";
    legacyEnvelope: Record<string, unknown>;
    expected: {
      schemaVersion: number;
      aggregateVersion: number | null;
      overlapLegacyVersion: number;
      translatedFromLegacy: boolean;
    };
  }>;
  negativeRejectionCases: Array<{
    id: string;
    mode: "overlap" | "strict";
    expectedErrorCode: string;
    input: Record<string, unknown>;
  }>;
};

function loadCompatibilityFixtures(): CompatibilityFixtureCorpus {
  const fixturePath = path.resolve(
    process.cwd(),
    "tests/fixtures/eventing/envelopeCompatibilityFixtures.v1.json",
  );
  return JSON.parse(fs.readFileSync(fixturePath, "utf-8")) as CompatibilityFixtureCorpus;
}

describe("DEN-27 / PLAT-011: ADR-0001 amended event envelope versioning", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("documents the PLAT-011 ADR-0001 amendment with explicit schemaVersion, aggregateVersion, and overlap/deprecation rules", () => {
    const adrPath = path.resolve(process.cwd(), "..", "docs/architecture/adr/ADR-0001-ph0-event-envelope-observability.md");
    const adrText = fs.readFileSync(adrPath, "utf-8");

    expect(adrText).toContain("PLAT-011");
    expect(adrText).toContain("schemaVersion");
    expect(adrText).toContain("aggregateVersion");
    expect(adrText).toContain("EVENT_ENVELOPE_VERSION_MODE");
    expect(adrText).toContain("overlap");
    expect(adrText).toContain("strict");
    expect(adrText).toContain("catalog.product.changed");
    expect(adrText).toContain("news.raw.ingested");
  });

  it("registers every active producer topic and covers all of them in the compatibility fixture corpus", () => {
    const fixtures = loadCompatibilityFixtures();
    const registeredTopics = listEventContracts().map((contract) => contract.topic).sort();
    const fixtureTopics = [...new Set(fixtures.legacyTranslationCases.map((item) => String(item.legacyEnvelope.topic)))].sort();

    expect(EVENT_ENVELOPE_VERSION_MODES).toEqual(["overlap", "strict"]);
    expect(registeredTopics).toEqual(fixtureTopics);
    expect(getEventContract("catalog.product.changed")).toMatchObject({
      topic: "catalog.product.changed",
      legacyVersionSemantics: "aggregate_version",
      currentSchemaVersion: 1,
      aggregateVersionRequired: true,
    });
    expect(getEventContract("news.raw.ingested")).toMatchObject({
      topic: "news.raw.ingested",
      legacyVersionSemantics: "schema_version",
      currentSchemaVersion: 1,
      aggregateVersionRequired: false,
    });
    expect(getEventContract("nonexistent.topic")).toBeNull();
    expect(Object.keys(EVENT_CONTRACT_REGISTRY).length).toBeGreaterThanOrEqual(18);
  });

  it("deterministically translates every legacy producer compatibility fixture without confusing contract and aggregate versions", () => {
    const fixtures = loadCompatibilityFixtures();

    for (const fixture of fixtures.legacyTranslationCases) {
      const first = translateLegacyEventEnvelope(fixture.legacyEnvelope, { mode: "overlap" });
      expect(first.translatedFromLegacy).toBe(fixture.expected.translatedFromLegacy);
      expect(first.legacySemanticsApplied).toBe(fixture.expectedLegacySemantics);
      expect(first.envelope.schemaVersion).toBe(fixture.expected.schemaVersion);
      expect(first.envelope.aggregateVersion).toBe(fixture.expected.aggregateVersion);
      expect(first.envelope.version).toBe(fixture.expected.overlapLegacyVersion);
      expect(first.deprecationWarning).toBeTruthy();

      // Idempotency: re-translating the canonical envelope produces exact equality with zero drift
      const second = translateLegacyEventEnvelope(first.envelope, { mode: "overlap" });
      expect(second.translatedFromLegacy).toBe(false);
      expect(second.envelope).toEqual(first.envelope);

      // Strict wire serialization removes deprecated version alias and passes strict validation
      const strictWire = serializeEnvelopeForWire(first.envelope, { mode: "strict", source: fixture.producer });
      expect("version" in strictWire.payload).toBe(false);
      expect("version" in strictWire.headers).toBe(false);
      expect(strictWire.payload.schemaVersion).toBe(fixture.expected.schemaVersion);
      expect(strictWire.payload.aggregateVersion).toBe(fixture.expected.aggregateVersion);
      expect(strictWire.headers.schemaVersion).toBe(String(fixture.expected.schemaVersion));
      expect(strictWire.headers.envelopeVersionMode).toBe("strict");

      const strictDecoded = translateLegacyEventEnvelope(
        {
          ...strictWire.payload,
          offset: first.envelope.offset,
        },
        { mode: "strict" },
      );
      expect(strictDecoded.translatedFromLegacy).toBe(false);
      expect(strictDecoded.envelope.schemaVersion).toBe(fixture.expected.schemaVersion);
      expect(strictDecoded.envelope.aggregateVersion).toBe(fixture.expected.aggregateVersion);
    }
  });

  it("fails closed on every negative compatibility fixture and invalid metadata/prototype-pollution inputs", () => {
    const fixtures = loadCompatibilityFixtures();

    for (const negativeCase of fixtures.negativeRejectionCases) {
      let thrown: unknown;
      try {
        translateLegacyEventEnvelope(negativeCase.input, { mode: negativeCase.mode });
      } catch (error) {
        thrown = error;
      }
      expect(thrown, negativeCase.id).toBeInstanceOf(EventEnvelopeContractError);
      expect((thrown as EventEnvelopeContractError).code, negativeCase.id).toBe(negativeCase.expectedErrorCode);
    }

    // Non-object, missing required fields, bad timestamp, prototype pollution
    expect(() => translateLegacyEventEnvelope(null)).toThrowError(EventEnvelopeContractError);
    expect(() => translateLegacyEventEnvelope({ topic: "", eventId: "e1", payload: {} })).toThrowError(
      /INVALID_ENVELOPE_METADATA|topic/i,
    );
    expect(() =>
      translateLegacyEventEnvelope({
        topic: "news.raw.ingested",
        eventId: "",
        occurredAt: "2026-12-30T10:00:00.000Z",
        schemaVersion: 1,
        aggregateVersion: null,
        payload: {},
      }),
    ).toThrowError(EventEnvelopeContractError);
    expect(() =>
      translateLegacyEventEnvelope({
        topic: "news.raw.ingested",
        eventId: "e-bad-date",
        occurredAt: "not-a-date",
        schemaVersion: 1,
        aggregateVersion: null,
        payload: {},
      }),
    ).toThrowError(EventEnvelopeContractError);

    const polluted = JSON.parse(
      '{"eventId":"e-pollute","topic":"news.raw.ingested","occurredAt":"2026-12-30T10:00:00.000Z","schemaVersion":1,"aggregateVersion":null,"payload":{"__proto__":{"polluted":true}}}',
    );
    expect(() => translateLegacyEventEnvelope(polluted)).toThrowError(EventEnvelopeContractError);
  });

  it("enforces external consumer admission preconditions and evaluates Twelve-Factor overlap/sunset status", () => {
    const admitted = assertExternalConsumerAdmission({
      consumerId: "daily-ev-news-serverless-go",
      topics: ["catalog.product.changed", "news.raw.ingested", "dedup.run.completed"],
      supportsExplicitVersions: true,
      mode: "strict",
    });
    expect(admitted).toMatchObject({
      admitted: true,
      consumerId: "daily-ev-news-serverless-go",
      mode: "strict",
      requiredFields: ["schemaVersion", "aggregateVersion"],
    });
    expect(admitted.contracts).toHaveLength(3);

    expect(() =>
      assertExternalConsumerAdmission({
        consumerId: "legacy-consumer",
        topics: ["catalog.product.changed"],
        supportsExplicitVersions: false,
      }),
    ).toThrowError(EventEnvelopeContractError);

    expect(() =>
      assertExternalConsumerAdmission({
        consumerId: "go-consumer",
        topics: ["unknown.topic.v1"],
        supportsExplicitVersions: true,
      }),
    ).toThrowError(EventEnvelopeContractError);

    expect(() =>
      assertExternalConsumerAdmission({
        consumerId: " ",
        topics: ["catalog.product.changed"],
        supportsExplicitVersions: true,
      }),
    ).toThrowError(EventEnvelopeContractError);

    expect(() =>
      assertExternalConsumerAdmission({
        consumerId: "go-consumer",
        topics: [],
        supportsExplicitVersions: true,
      }),
    ).toThrowError(EventEnvelopeContractError);

    const overlapBeforeSunset = resolveEnvelopeOverlapStatus({
      mode: "overlap",
      sunsetAt: "2027-06-30T00:00:00.000Z",
      now: new Date("2026-12-31T00:00:00.000Z"),
    });
    expect(overlapBeforeSunset).toEqual({
      mode: "overlap",
      sunsetAt: "2027-06-30T00:00:00.000Z",
      legacyAliasEmitted: true,
      legacyAccepted: true,
      sunsetExceeded: false,
    });

    const overlapAfterSunset = resolveEnvelopeOverlapStatus({
      mode: "overlap",
      sunsetAt: "2026-01-01T00:00:00.000Z",
      now: new Date("2026-12-31T00:00:00.000Z"),
    });
    expect(overlapAfterSunset.sunsetExceeded).toBe(true);

    const strictStatus = resolveEnvelopeOverlapStatus({
      mode: "strict",
      sunsetAt: "2027-06-30T00:00:00.000Z",
      now: new Date("2026-12-31T00:00:00.000Z"),
    });
    expect(strictStatus).toEqual({
      mode: "strict",
      sunsetAt: "2027-06-30T00:00:00.000Z",
      legacyAliasEmitted: false,
      legacyAccepted: false,
      sunsetExceeded: false,
    });
  });

  it("verifies all domain producers emit explicit schemaVersion and aggregateVersion without conflating them", async () => {
    // 1. Catalog broker publisher: schemaVersion=1, aggregateVersion=event.aggregateVersion (4)
    const publishedMessages: EventBrokerMessage[] = [];
    const broker: EventBrokerPublisher = {
      provider: "kafka",
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(async () => undefined),
      publish: vi.fn(async (msg) => {
        publishedMessages.push(msg);
      }),
      close: vi.fn(async () => undefined),
    };
    const decision: EventBrokerRoutingDecision = {
      topic: "catalog.product.changed",
      selectedProvider: "kafka",
      recommendedProvider: "kafka",
      reason: "policy:kafka",
      warning: null,
    };
    const catalogPublisher = new CatalogEventBrokerPublisher(() => ({ publisher: broker, decision }));
    await catalogPublisher.publish({
      deliveryId: "dlv-1",
      id: "cat-1",
      aggregateId: "prod-1",
      aggregateVersion: 4,
      eventType: "catalog.product.changed",
      payload: { productId: "prod-1", reason: "updated" },
      attempts: 1,
      occurredAt: "2026-12-30T12:00:00.000Z",
    });
    expect(publishedMessages).toHaveLength(1);
    expect(publishedMessages[0].payload).toMatchObject({
      schemaVersion: 1,
      aggregateVersion: 4,
    });
    expect(publishedMessages[0].headers).toMatchObject({
      schemaVersion: "1",
      aggregateVersion: "4",
    });

    // 2. Content application -> dedup.run.requested
    const enqueueSpy = vi.spyOn(eventOutboxRepository, "enqueue").mockResolvedValue(true);
    await requestDedupRunFromContentApplication({
      runId: "run-content-1",
      days: 3,
      trigger: "pipeline",
      runner: {
        runRecent: vi.fn(async () => ({ runId: "dedup-1", status: "success" as const, duplicatesCount: 0 })),
      },
      occurredAt: "2026-12-30T12:01:00.000Z",
    });
    expect(enqueueSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        topic: "dedup.run.requested",
        schemaVersion: 1,
        aggregateVersion: null,
      }),
      { source: "content.application" },
    );

    // 3. CPO event bus
    const cpoBus = new InMemoryKafkaLikeEventBus();
    const cpoEnvelope = await cpoBus.publish("pricing.scrape.requested", "tenant-1", { cpoKey: "zes" });
    expect(cpoEnvelope.schemaVersion).toBe(1);
    expect(cpoEnvelope.aggregateVersion).toBeNull();

    // 4. Dedup event bus
    const dedupBus = new InMemoryDedupEventBus();
    const dedupEnvelope = await dedupBus.publish("dedup.run.completed", "run-1", { runId: "run-1" });
    expect(dedupEnvelope.schemaVersion).toBe(1);
    expect(dedupEnvelope.aggregateVersion).toBeNull();

    // 5. Shorts publishing outbox event
    const shortsEvent = buildShortsCloudEvent({
      idempotencyKey: "short-idem-1",
      short: {
        shortId: "short-1",
        articleId: "art-1",
        sourceRunId: "run-1",
        sourceUrl: "https://example.com/ev",
        mediaPath: "/media/short-1.mp4",
        aspectRatio: "9:16",
        width: 1080,
        height: 1920,
        durationSeconds: 30,
        hook: "EV battery breakthrough",
        captions: ["EV battery breakthrough"],
        hashtags: ["#EV"],
      },
      dryRun: true,
      results: [{ platform: "youtube_shorts", mode: "dry-run", status: "dry_run_recorded", externalPostId: "dry-1" }],
      offset: 1,
      now: new Date("2026-12-30T12:02:00.000Z"),
    });
    expect(shortsEvent.schemaVersion).toBe(1);
    expect(shortsEvent.aggregateVersion).toBeNull();

    // 6. Engagement analytics outbox event
    const engEvent = buildEngagementCloudEvent({
      idempotencyKey: "eng-idem-1",
      windowStart: "2026-12-29T00:00:00.000Z",
      windowEnd: "2026-12-30T00:00:00.000Z",
      dryRun: true,
      ingestedCount: 5,
      platforms: ["x"],
      dashboard: {
        totalReach: 1000,
        totalEngagements: 100,
        overallEngagementRate: 0.1,
        platforms: [],
        cohorts: [],
        topContentIds: [],
      },
      offset: 1,
      now: new Date("2026-12-30T12:03:00.000Z"),
    });
    expect(engEvent.schemaVersion).toBe(1);
    expect(engEvent.aggregateVersion).toBeNull();

    // 7. Self-optimisation outbox event
    const optEvent = buildSelfOptimisationOutboxEvent({
      topic: "experiment.assigned.v1",
      idempotencyKey: "opt-idem-1",
      experimentId: "exp-1",
      payload: { experimentId: "exp-1", variant: "control" },
      offset: 1,
      now: new Date("2026-12-30T12:04:00.000Z"),
    });
    expect(optEvent.schemaVersion).toBe(1);
    expect(optEvent.aggregateVersion).toBeNull();
  });

  it("persists explicit schemaVersion and aggregateVersion on EventOutboxModel and translates legacy DB rows on read/dispatch", async () => {
    const createSpy = vi.spyOn(EventOutboxModel, "create").mockResolvedValue({} as never);
    const repo = new EventOutboxRepository();

    const catalogEnvelope = createCanonicalEventEnvelope({
      topic: "catalog.product.changed",
      key: "prod-9",
      aggregateId: "prod-9",
      correlationId: "corr-9",
      schemaVersion: 1,
      aggregateVersion: 9,
      offset: 9,
      occurredAt: "2026-12-30T13:00:00.000Z",
      payload: { productId: "prod-9" },
    });
    expect(await repo.enqueue(catalogEnvelope, { source: "catalog.broker_publisher" })).toBe(true);
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        topic: "catalog.product.changed",
        schemaVersion: 1,
        aggregateVersion: 9,
        version: 9,
      }),
    );

    // Legacy DB row (no schemaVersion/aggregateVersion persisted) for catalog.product.changed
    const legacyCatalogRow = {
      eventId: "cat-legacy-row-5",
      idempotencyKey: "catalog:cat-legacy-row-5",
      topic: "catalog.product.changed",
      key: "prod-5",
      aggregateId: "prod-5",
      correlationId: "corr-5",
      version: 5,
      offset: 5,
      occurredAt: new Date("2026-12-30T13:05:00.000Z"),
      publishedAt: new Date("2026-12-30T13:05:00.000Z"),
      payload: { productId: "prod-5" },
      source: "catalog.broker_publisher",
      attempts: 0,
      maxAttempts: 5,
      status: "pending",
      nextAttemptAt: new Date("2026-12-30T13:05:00.000Z"),
      claimedBy: null,
      claimedAt: null,
      dispatchedAt: null,
      lastError: null,
      createdAt: new Date("2026-12-30T13:05:00.000Z"),
      updatedAt: new Date("2026-12-30T13:05:00.000Z"),
    };
    vi.spyOn(EventOutboxModel, "findOne").mockReturnValue({
      lean: vi.fn(async () => legacyCatalogRow),
    } as never);

    const hydrated = await repo.getByEventId("cat-legacy-row-5");
    expect(hydrated).toMatchObject({
      eventId: "cat-legacy-row-5",
      schemaVersion: 1,
      aggregateVersion: 5,
      version: 5,
    });

    // Dispatcher respects EVENT_ENVELOPE_VERSION_MODE (strict omits deprecated version on wire)
    const published: EventBrokerMessage[] = [];
    const mockBroker: EventBrokerPublisher = {
      provider: "kafka",
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(async () => undefined),
      publish: vi.fn(async (msg) => {
        published.push(msg);
      }),
      close: vi.fn(async () => undefined),
    };
    const mockRepo = {
      claimBatch: vi.fn(async () => [hydrated!]),
      markDispatched: vi.fn(async () => ({ ...hydrated!, status: "dispatched", dispatchedAt: "2026-12-30T13:06:00.000Z" })),
      upsertConsumerOffset: vi.fn(async () => undefined),
      recordDispatchRun: vi.fn(async () => undefined),
    } as unknown as EventOutboxRepository;

    const prevMode = env.EVENT_ENVELOPE_VERSION_MODE;
    try {
      (env as { EVENT_ENVELOPE_VERSION_MODE: "overlap" | "strict" }).EVENT_ENVELOPE_VERSION_MODE = "strict";
      const dispatcher = new EventOutboxDispatcher(mockRepo, mockBroker, { enabled: true });
      const res = await dispatcher.dispatchOnce();
      expect(res.dispatched).toBe(1);
      expect(published).toHaveLength(1);
      expect(published[0].payload).toMatchObject({
        schemaVersion: 1,
        aggregateVersion: 5,
      });
      expect("version" in (published[0].payload as Record<string, unknown>)).toBe(false);
      expect(published[0].headers).toMatchObject({
        schemaVersion: "1",
        aggregateVersion: "5",
        envelopeVersionMode: "strict",
      });
      expect("version" in (published[0].headers || {})).toBe(false);
    } finally {
      (env as { EVENT_ENVELOPE_VERSION_MODE: "overlap" | "strict" }).EVENT_ENVELOPE_VERSION_MODE = prevMode;
    }
  });

  it("validates explicit and conflicting versions inside RestrictedImplementationConsumer", async () => {
    const worktree: RestrictedWorktreePort = {
      async createIsolatedWorktree({ worktreeId, baseCommitSha }) {
        return { worktreePath: `/tmp/isolated-den27/${worktreeId}`, baseCommitSha };
      },
      async generateImmutablePatch() {
        return {
          artifactId: "patch-den27",
          diff: "diff --git a/nodejs/tests/fixtures/s.html b/nodejs/tests/fixtures/s.html\n+ok\n",
          touchedPaths: ["nodejs/tests/fixtures/s.html"],
          immutable: true,
        };
      },
      async runBoundedTests({ maxDurationMs, maxTestFiles }) {
        return { passed: true, executedFiles: 1, durationMs: 5, maxDurationMs, maxTestFiles };
      },
      async cleanupWorktree() {},
    };

    const consumer = new RestrictedImplementationConsumer(
      new InMemoryRestrictedImplementationInbox(),
      worktree,
      () => new Date("2026-12-30T14:00:00.000Z"),
      { enabled: true },
    );

    const basePayload = {
      proposalId: "prop-den27",
      implementationRequestId: "req-den27",
      changeType: "selector_fixture" as const,
      targetAreas: ["selector_fixture", "connector_tests"] as const,
      approvedBy: "operator-1",
      approvedAt: "2026-12-30T13:55:00.000Z",
      policyVersion: SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version,
    };

    const validResult = await consumer.consume({
      eventId: "scraper-imp-valid",
      idempotencyKey: "scraper-improvement:prop-den27:implementation:v1",
      topic: SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC,
      key: "prop-den27",
      aggregateId: "prop-den27",
      correlationId: "scraper-improvement:prop-den27",
      schemaVersion: 1,
      aggregateVersion: null,
      occurredAt: "2026-12-30T13:55:00.000Z",
      payload: basePayload,
    });
    expect(validResult.status).toBe("succeeded");

    await expect(
      consumer.consume({
        eventId: "scraper-imp-conflict",
        idempotencyKey: "scraper-improvement:prop-den27-bad:implementation:v1",
        topic: SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC,
        key: "prop-den27",
        aggregateId: "prop-den27",
        correlationId: "scraper-improvement:prop-den27",
        schemaVersion: 1,
        aggregateVersion: null,
        version: 2,
        occurredAt: "2026-12-30T13:55:00.000Z",
        payload: basePayload,
      }),
    ).rejects.toBeInstanceOf(RestrictedImplementationError);
  });

  it("covers contractRegistry metadata, offset, and legacy translation edge cases", () => {
    expect(() =>
      translateLegacyEventEnvelope({
        eventId: "e-no-payload",
        topic: "news.raw.ingested",
        occurredAt: "2026-12-30T10:00:00.000Z",
        schemaVersion: 1,
      }),
    ).toThrowError(EventEnvelopeContractError);

    expect(() =>
      translateLegacyEventEnvelope({
        eventId: "e-bad-offset",
        topic: "news.raw.ingested",
        occurredAt: "2026-12-30T10:00:00.000Z",
        schemaVersion: 1,
        aggregateVersion: null,
        offset: 0,
        payload: {},
      }),
    ).toThrowError(EventEnvelopeContractError);

    expect(() =>
      translateLegacyEventEnvelope({
        eventId: "e-missing-ver",
        topic: "news.raw.ingested",
        occurredAt: "2026-12-30T10:00:00.000Z",
        payload: {},
      }),
    ).toThrowError(EventEnvelopeContractError);

    expect(() =>
      translateLegacyEventEnvelope({
        eventId: "e-cat-legacy-conflict",
        topic: "catalog.product.changed",
        occurredAt: "2026-12-30T10:00:00.000Z",
        version: 4,
        aggregateVersion: 5,
        payload: { productId: "prod-1" },
      }),
    ).toThrowError(EventEnvelopeContractError);

    const legacyCatalogMatchingAgg = translateLegacyEventEnvelope({
      eventId: "e-cat-legacy-match",
      topic: "catalog.product.changed",
      occurredAt: "2026-12-30T10:00:00.000Z",
      version: 4,
      aggregateVersion: 4,
      payload: { productId: "prod-1" },
    });
    expect(legacyCatalogMatchingAgg.envelope.schemaVersion).toBe(1);
    expect(legacyCatalogMatchingAgg.envelope.aggregateVersion).toBe(4);

    expect(() =>
      translateLegacyEventEnvelope({
        eventId: "e-ing-legacy-bad-schema",
        topic: "news.raw.ingested",
        occurredAt: "2026-12-30T10:00:00.000Z",
        version: 9,
        payload: {},
      }),
    ).toThrowError(EventEnvelopeContractError);

    const legacyIngWithAgg = translateLegacyEventEnvelope({
      eventId: "e-ing-legacy-agg",
      topic: "news.raw.ingested",
      occurredAt: "2026-12-30T10:00:00.000Z",
      version: 1,
      aggregateVersion: 2,
      payload: {},
    });
    expect(legacyIngWithAgg.envelope.schemaVersion).toBe(1);
    expect(legacyIngWithAgg.envelope.aggregateVersion).toBe(2);
  });

  it("persists explicit schemaVersion and aggregateVersion through MongoScraperImprovementRepository and reads advisories", async () => {
    vi.resetModules();
    const createdOutboxDocs: Array<Record<string, unknown>> = [];
    const fakeSession = { id: "sess-den27" };
    const proposalDoc = {
      _id: "prop-repo-1",
      runId: "run-repo-1",
      sourceId: "507f1f77bcf86cd799439011",
      sourceName: "EV Daily",
      advisoryAction: "adjust_selector",
      diagnosis: "Selector missed headline",
      issueCodes: ["empty_title"],
      requestedReason: "Fix headline extraction",
      requestedBy: "operator-1",
      status: "proposed",
      changeType: "selector_fixture",
      title: "Update headline selector",
      rationale: "Match updated DOM",
      targetAreas: ["selector_fixture"],
      validationSteps: ["npm test"],
      riskLevel: "low",
      provider: "local",
      model: "local-model",
      durationMs: 120,
      governance: {
        policyVersion: SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version,
        decision: "allow",
        principlesApplied: ["least-privilege"],
        skillsetsApplied: ["tdd"],
        checks: [{ id: "sandbox", passed: true, detail: "ok" }],
        humanApprovalRequired: true,
        sandboxRequired: true,
        toolAuthority: "none",
      },
      implementation: {
        status: "not_requested",
        requestId: null,
        requestedAt: null,
        startedAt: null,
        finishedAt: null,
        lastError: null,
      },
      createdAt: new Date("2026-12-30T10:00:00.000Z"),
      decidedAt: null,
      decidedBy: null,
      decisionReason: null,
    };

    const queryChain = (result: unknown) => {
      const chain: Record<string, unknown> = {
        sort: vi.fn(() => chain),
        skip: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        select: vi.fn(() => chain),
        lean: vi.fn(async () => result),
      };
      return chain;
    };

    const findById = vi.fn(() => queryChain(proposalDoc));
    const find = vi.fn(() => queryChain([proposalDoc]));
    const createProposal = vi.fn(async () => ({ toObject: () => proposalDoc }));
    const findOneAndUpdate = vi.fn(() =>
      queryChain({
        ...proposalDoc,
        status: "approved_for_sandbox",
        decidedAt: new Date("2026-12-30T11:00:00.000Z"),
        decidedBy: "owner-1",
        decisionReason: "Approved",
        implementation: {
          status: "queued",
          requestId: "req-repo-1",
          requestedAt: new Date("2026-12-30T11:00:00.000Z"),
          startedAt: null,
          finishedAt: null,
          lastError: null,
        },
      }),
    );
    const createOutbox = vi.fn(async (docs: Array<Record<string, unknown>>) => {
      createdOutboxDocs.push(...docs);
      return docs;
    });
    const pipelineRunExists = vi.fn(async () => ({ _id: "run-repo-1" }));
    const sourceFindById = vi.fn(() => queryChain({ name: "EV Daily" }));
    const pipelineLogFindOne = vi.fn(() =>
      queryChain({
        payload: {
          scrapeAdvisory: {
            advisory: true,
            action: "adjust_selector",
            diagnosis: "Selector drift",
            issueCodes: ["selector_drift"],
          },
        },
      }),
    );

    vi.doMock("../src/infrastructure/mongodb/connection.js", () => ({
      withMongoTransaction: vi.fn(async (work: (session: unknown) => Promise<unknown>) => work(fakeSession)),
    }));
    vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
      ScraperImprovementProposalModel: {
        create: createProposal,
        findById,
        find,
        findOneAndUpdate,
      },
      EventOutboxModel: {
        create: createOutbox,
      },
      PipelineRunModel: {
        exists: pipelineRunExists,
      },
      SourceModel: {
        findById: sourceFindById,
      },
      PipelineLogModel: {
        findOne: pipelineLogFindOne,
      },
    }));

    try {
      const {
        MongoScraperImprovementRepository,
        MongoScraperImprovementEvidenceReader,
      } = await import("../src/infrastructure/mongodb/scraperImprovementRepository.js");

      const repo = new MongoScraperImprovementRepository();
      const created = await repo.create({
        id: "prop-repo-1",
        runId: "run-repo-1",
        sourceId: "507f1f77bcf86cd799439011",
        sourceName: "EV Daily",
        advisoryAction: "adjust_selector",
        diagnosis: "Selector missed headline",
        issueCodes: ["empty_title"],
        requestedReason: "Fix headline extraction",
        requestedBy: "operator-1",
        status: "proposed",
        changeType: "selector_fixture",
        title: "Update headline selector",
        rationale: "Match updated DOM",
        targetAreas: ["selector_fixture"],
        validationSteps: ["npm test"],
        riskLevel: "low",
        provider: "local",
        model: "local-model",
        durationMs: 120,
        governance: {
          policyVersion: SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version,
          decision: "allow",
          principlesApplied: ["least-privilege"],
          skillsetsApplied: ["tdd"],
          checks: [{ id: "sandbox", passed: true, detail: "ok" }],
          humanApprovalRequired: true,
          sandboxRequired: true,
          toolAuthority: "none",
        },
        implementation: {
          status: "not_requested",
          requestId: null,
          requestedAt: null,
          startedAt: null,
          finishedAt: null,
          lastError: null,
        },
        createdAt: "2026-12-30T10:00:00.000Z",
        decidedAt: null,
        decidedBy: null,
        decisionReason: null,
      });
      expect(created.id).toBe("prop-repo-1");

      expect((await repo.findById("prop-repo-1"))?.id).toBe("prop-repo-1");
      findById.mockReturnValueOnce(queryChain(null));
      expect(await repo.findById("missing")).toBeNull();

      expect(await repo.list({ limit: 10, offset: 0 })).toHaveLength(1);

      const decided = await repo.decide({
        id: "prop-repo-1",
        status: "approved_for_sandbox",
        decidedAt: "2026-12-30T11:00:00.000Z",
        decidedBy: "owner-1",
        decisionReason: "Approved",
        implementationRequest: {
          requestId: "req-repo-1",
          proposalId: "prop-repo-1",
          requestedAt: "2026-12-30T11:00:00.000Z",
          requestedBy: "owner-1",
          correlationId: "corr-repo-1",
        },
      });
      expect(decided?.status).toBe("approved_for_sandbox");
      expect(createdOutboxDocs).toHaveLength(1);
      expect(createdOutboxDocs[0]).toMatchObject({
        topic: SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC,
        schemaVersion: 1,
        aggregateVersion: null,
        version: 1,
        source: "scraper-improvement",
      });

      findOneAndUpdate.mockReturnValueOnce(queryChain(null));
      expect(
        await repo.decide({
          id: "prop-repo-1",
          status: "rejected",
          decidedAt: "2026-12-30T11:05:00.000Z",
          decidedBy: "owner-1",
          decisionReason: "Already decided",
          implementationRequest: null,
        }),
      ).toBeNull();

      const reader = new MongoScraperImprovementEvidenceReader();
      expect(await reader.findAdvisory("run-repo-1", "not-an-object-id")).toBeNull();
      const advisory = await reader.findAdvisory("run-repo-1", "507f1f77bcf86cd799439011");
      expect(advisory).toMatchObject({
        runId: "run-repo-1",
        sourceId: "507f1f77bcf86cd799439011",
        sourceName: "EV Daily",
        advisoryAction: "adjust_selector",
        issueCodes: ["selector_drift"],
      });
      pipelineLogFindOne.mockReturnValueOnce(queryChain(null));
      expect(await reader.findAdvisory("run-repo-1", "507f1f77bcf86cd799439011")).toBeNull();
    } finally {
      vi.doUnmock("../src/infrastructure/mongodb/connection.js");
      vi.doUnmock("../src/infrastructure/mongodb/models.js");
      vi.resetModules();
    }
  });

  it("validates selfOptimisation domain contracts and experiment.concluded.v1 explicit versioning", () => {
    const concluded = buildSelfOptimisationOutboxEvent({
      topic: "experiment.concluded.v1",
      idempotencyKey: "opt-conclude-1",
      experimentId: "exp-1",
      payload: { experimentId: "exp-den27", winner: "treatment" },
      offset: 2,
      now: new Date("2026-12-30T14:10:00.000Z"),
    });
    expect(concluded.schemaVersion).toBe(1);
    expect(concluded.aggregateVersion).toBeNull();
    expect(concluded.version).toBe(1);

    expect(() =>
      validateCreateExperimentCommand({
        idempotencyKey: "idem-dup",
        experimentId: "exp-dup",
        dimension: "trend_weights",
        hypothesis: "Duplicate variant IDs must fail",
        controlVariant: { variantId: "same", label: "Control", config: {} },
        treatmentVariant: { variantId: "same", label: "Treatment", config: {} },
      }),
    ).toThrowError(SelfOptimisationError);

    expect(() =>
      mergeTrendWeights(DEFAULT_TREND_WEIGHTS, {
        novelty: 1,
        engagementVelocity: 1,
        sourceAuthority: 1,
        turkiyeRelevance: 1,
      }),
    ).toThrowError(SelfOptimisationError);

    expect(
      cloneSafePromptTemplates({ existing: "keep" }, { templateId: "ev_summary", systemHint: "concise" }),
    ).toEqual({ existing: "keep", ev_summary: "concise" });

    expect(() => validateMetricSamples([] as never, "control")).toThrowError(SelfOptimisationError);
    expect(() => validateMetricSamples({ control: { impressions: 0, engagements: 0 } }, "control")).toThrowError(
      SelfOptimisationError,
    );
  });

  it("fails closed in RestrictedImplementationConsumer when EVENT_ENVELOPE_VERSION_MODE is strict and all version fields are omitted", async () => {
    const worktree: RestrictedWorktreePort = {
      async createIsolatedWorktree({ worktreeId, baseCommitSha }) {
        return { worktreePath: `/tmp/isolated-den209/${worktreeId}`, baseCommitSha };
      },
      async generateImmutablePatch() {
        return {
          artifactId: "patch-den209",
          diff: "diff --git a/nodejs/tests/fixtures/s.html b/nodejs/tests/fixtures/s.html\n+ok\n",
          touchedPaths: ["nodejs/tests/fixtures/s.html"],
          immutable: true,
        };
      },
      async runBoundedTests({ maxDurationMs, maxTestFiles }) {
        return { passed: true, executedFiles: 1, durationMs: 5, maxDurationMs, maxTestFiles };
      },
      async cleanupWorktree() {},
    };

    const consumer = new RestrictedImplementationConsumer(
      new InMemoryRestrictedImplementationInbox(),
      worktree,
      () => new Date("2026-12-30T14:00:00.000Z"),
      { enabled: true },
    );

    const prevMode = env.EVENT_ENVELOPE_VERSION_MODE;
    try {
      (env as { EVENT_ENVELOPE_VERSION_MODE: "overlap" | "strict" }).EVENT_ENVELOPE_VERSION_MODE = "strict";
      await expect(
        consumer.consume({
          eventId: "scraper-imp-unversioned-strict",
          idempotencyKey: "scraper-improvement:prop-den209:implementation:v1",
          topic: SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC,
          key: "prop-den209",
          aggregateId: "prop-den209",
          correlationId: "scraper-improvement:prop-den209",
          occurredAt: "2026-12-30T13:55:00.000Z",
          payload: {
            proposalId: "prop-den209",
            implementationRequestId: "req-den209",
            changeType: "selector_fixture",
            targetAreas: ["selector_fixture", "connector_tests"],
            approvedBy: "operator-1",
            approvedAt: "2026-12-30T13:55:00.000Z",
            policyVersion: SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version,
          },
        }),
      ).rejects.toMatchObject({
        statusCode: 400,
        code: "invalid_implementation_event",
        message: expect.stringMatching(/LEGACY_VERSION_DEPRECATED/),
      });
    } finally {
      (env as { EVENT_ENVELOPE_VERSION_MODE: "overlap" | "strict" }).EVENT_ENVELOPE_VERSION_MODE = prevMode;
    }
  });

  it("enforces positive aggregateVersion invariant on createCanonicalEventEnvelope for catalog.product.changed even when null is passed", () => {
    const withNullAgg = createCanonicalEventEnvelope({
      topic: "catalog.product.changed",
      key: "prod-null-agg",
      offset: 3,
      aggregateVersion: null,
      payload: { productId: "prod-null-agg" },
    });
    expect(withNullAgg.schemaVersion).toBe(1);
    expect(withNullAgg.aggregateVersion).toBe(1);
    expect(withNullAgg.version).toBe(1);

    const withNullAggAndLegacyVersion = createCanonicalEventEnvelope({
      topic: "catalog.product.changed",
      key: "prod-null-agg-v6",
      offset: 6,
      aggregateVersion: null,
      version: 6,
      payload: { productId: "prod-null-agg-v6" },
    });
    expect(withNullAggAndLegacyVersion.schemaVersion).toBe(1);
    expect(withNullAggAndLegacyVersion.aggregateVersion).toBe(6);
    expect(withNullAggAndLegacyVersion.version).toBe(6);
  });

  it("validates Twelve-Factor blank/padded EVENT_ENVELOPE_VERSION_MODE and ISO-8601 EVENT_ENVELOPE_DEPRECATION_SUNSET_AT in env and runtimeAdmin", async () => {
    const saved = {
      SKIP_DOTENV_LOAD: process.env.SKIP_DOTENV_LOAD,
      EVENT_ENVELOPE_VERSION_MODE: process.env.EVENT_ENVELOPE_VERSION_MODE,
      EVENT_ENVELOPE_DEPRECATION_SUNSET_AT: process.env.EVENT_ENVELOPE_DEPRECATION_SUNSET_AT,
      RUNTIME_CONFIG_FILE: process.env.RUNTIME_CONFIG_FILE,
      RUNTIME_CONFIG_WRITABLE: process.env.RUNTIME_CONFIG_WRITABLE,
    };
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "den209-env-"));
    const runtimeFile = path.join(tempDir, "runtime.env");
    fs.writeFileSync(runtimeFile, "", "utf-8");

    try {
      process.env.SKIP_DOTENV_LOAD = "true";
      process.env.RUNTIME_CONFIG_FILE = runtimeFile;
      process.env.RUNTIME_CONFIG_WRITABLE = "true";

      vi.resetModules();
      process.env.EVENT_ENVELOPE_VERSION_MODE = "   ";
      process.env.EVENT_ENVELOPE_DEPRECATION_SUNSET_AT = "   ";
      const blankEnv = (await import("../src/config/env.js")).env;
      expect(blankEnv.EVENT_ENVELOPE_VERSION_MODE).toBe("overlap");
      expect(blankEnv.EVENT_ENVELOPE_DEPRECATION_SUNSET_AT).toBe("2027-06-30T00:00:00.000Z");

      vi.resetModules();
      process.env.EVENT_ENVELOPE_VERSION_MODE = " STRICT ";
      process.env.EVENT_ENVELOPE_DEPRECATION_SUNSET_AT = "2027-09-15T12:30:00Z";
      const strictEnv = (await import("../src/config/env.js")).env;
      expect(strictEnv.EVENT_ENVELOPE_VERSION_MODE).toBe("strict");
      expect(strictEnv.EVENT_ENVELOPE_DEPRECATION_SUNSET_AT).toBe("2027-09-15T12:30:00.000Z");

      vi.resetModules();
      process.env.EVENT_ENVELOPE_VERSION_MODE = "overlap";
      process.env.EVENT_ENVELOPE_DEPRECATION_SUNSET_AT = "not-a-timestamp";
      await expect(import("../src/config/env.js")).rejects.toThrow();

      vi.resetModules();
      process.env.EVENT_ENVELOPE_VERSION_MODE = "overlap";
      process.env.EVENT_ENVELOPE_DEPRECATION_SUNSET_AT = "2027-06-30T00:00:00.000Z";
      const { updateConfig } = await import("../src/services/runtimeAdmin.js");
      expect(() => updateConfig("EVENT_ENVELOPE_DEPRECATION_SUNSET_AT", "not-a-timestamp")).toThrow(
        /ISO-8601/i,
      );
      const updated = updateConfig("EVENT_ENVELOPE_DEPRECATION_SUNSET_AT", "2027-12-31T23:59:59Z");
      expect(updated.value).toBe("2027-12-31T23:59:59.000Z");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      vi.resetModules();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("pins patched glob (>= 15.0.14), minimatch (>= 11.0.33), and ws (>= 8.23.4) overrides in nodejs/package.json and lockfile", () => {
    const parseSemver = (raw: string): [number, number, number] => {
      const match = String(raw || "").match(/(\d+)\.(\d+)\.(\d+)/);
      expect(match, `expected semver in "${raw}"`).toBeTruthy();
      return [Number(match![1]), Number(match![2]), Number(match![3])];
    };
    const isAtLeast = (actual: string, minimum: [number, number, number]): boolean => {
      const [a, b, c] = parseSemver(actual);
      if (a !== minimum[0]) return a > minimum[0];
      if (b !== minimum[1]) return b > minimum[1];
      return c >= minimum[2];
    };

    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf-8")) as {
      overrides?: Record<string, string>;
    };
    const lock = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package-lock.json"), "utf-8")) as {
      packages?: Record<string, { version?: string }>;
    };

    expect(isAtLeast(pkg.overrides?.glob ?? "", [15, 0, 14])).toBe(true);
    expect(isAtLeast(pkg.overrides?.minimatch ?? "", [11, 0, 33])).toBe(true);
    expect(isAtLeast(pkg.overrides?.ws ?? "", [8, 23, 4])).toBe(true);

    expect(isAtLeast(lock.packages?.["node_modules/glob"]?.version ?? "", [15, 0, 14])).toBe(true);
    expect(isAtLeast(lock.packages?.["node_modules/minimatch"]?.version ?? "", [11, 0, 33])).toBe(true);
    expect(isAtLeast(lock.packages?.["node_modules/ws"]?.version ?? "", [8, 23, 4])).toBe(true);
  });

  it("persists explicit schemaVersion and aggregateVersion in MongoShortsOutboxStore and exercises MongoShortsPublishIdempotencyStore defaults", async () => {
    const savedReceipts: Array<Record<string, unknown>> = [];
    const savedOutbox: Array<Record<string, unknown>> = [];
    const receiptModel = {
      findOne: vi.fn(({ idempotencyKey }: { idempotencyKey: string }) => {
        const match = savedReceipts.find((row) => row.idempotencyKey === idempotencyKey) ?? null;
        const query = {
          session: vi.fn(() => query),
          lean: vi.fn(async () => match as never),
        };
        return query;
      }),
      create: vi.fn(async (docs: Array<Record<string, unknown>>) => {
        savedReceipts.push(...docs);
        return docs;
      }),
    };
    const outboxModel = {
      create: vi.fn(async (docs: Array<Record<string, unknown>>) => {
        savedOutbox.push(...docs);
        return docs;
      }),
    };

    const idempotency = new MongoShortsPublishIdempotencyStore(receiptModel);
    const outbox = new MongoShortsOutboxStore(outboxModel);

    expect(await idempotency.findByIdempotencyKey("missing-key")).toBeNull();
    const outboxEvent = buildShortsCloudEvent({
      idempotencyKey: "short-repo-1",
      short: {
        shortId: "short-repo-1",
        articleId: "art-1",
        sourceRunId: "run-1",
        sourceUrl: "https://example.com/short-1",
        mediaPath: "/media/short-1.mp4",
        aspectRatio: "9:16",
        width: 1080,
        height: 1920,
        durationSeconds: 28,
        hook: "EV battery update",
        captions: ["EV battery update"],
        hashtags: ["#EV"],
      },
      dryRun: true,
      results: [{ platform: "youtube_shorts", mode: "dry-run", status: "dry_run_recorded", externalPostId: "dry-repo-1" }],
      offset: 1,
      now: new Date("2026-12-30T15:00:00.000Z"),
    });

    await idempotency.save("short-repo-1", {
      shortId: "short-repo-1",
      dryRun: true,
      deduplicated: false,
      results: [{ platform: "youtube_shorts", mode: "dry-run", status: "dry_run_recorded", externalPostId: "dry-repo-1" }],
      outboxEvent,
    });
    const loadedNoSession = await idempotency.findByIdempotencyKey("short-repo-1");
    expect(loadedNoSession?.shortId).toBe("short-repo-1");
    const loadedWithSession = await idempotency.findByIdempotencyKey("short-repo-1", { session: { id: "s1" } });
    expect(loadedWithSession?.outboxEvent.schemaVersion).toBe(1);

    await outbox.enqueue(outboxEvent);
    await outbox.enqueue(outboxEvent, { session: { id: "s1" } });
    expect(savedOutbox).toHaveLength(2);
    expect(savedOutbox[0]).toMatchObject({
      topic: "den.shorts.dispatched.v1",
      schemaVersion: 1,
      aggregateVersion: null,
      version: 1,
    });

    const defaultDeps = createMongoShortsPublishingDeps({
      channelModes: {
        getMode: vi.fn(async () => "dry-run" as const),
      },
    });
    expect(defaultDeps.idempotency).toBeInstanceOf(MongoShortsPublishIdempotencyStore);
    expect(defaultDeps.outbox).toBeInstanceOf(MongoShortsOutboxStore);
    expect(typeof defaultDeps.runInTransaction).toBe("function");
  });

  it("covers content/application dedup triggers, strict outbox error propagation, normalization topic mapping, enrichment, and status transition errors", async () => {
    await expect(
      requestDedupRunFromContentApplication({
        runId: "   ",
        days: 3,
        trigger: "api",
        runner: { runRecent: vi.fn() },
      }),
    ).rejects.toThrow(/runId is required/i);

    const enqueueSpy = vi.spyOn(eventOutboxRepository, "enqueue").mockRejectedValueOnce(new Error("outbox_down"));
    const prevStrict = env.EVENT_OUTBOX_STRICT;
    try {
      (env as { EVENT_OUTBOX_STRICT: boolean }).EVENT_OUTBOX_STRICT = false;
      const nonStrictRes = await requestDedupRunFromContentApplication({
        runId: "run-api-1",
        days: Number.NaN,
        trigger: "api",
        runner: {
          runRecent: vi.fn(async () => ({ runId: "dedup-api-1", status: "failed" as const, duplicatesCount: 2 })),
        },
      });
      expect(nonStrictRes).toEqual({
        duplicatesCount: 2,
        requestedEventId: null,
        dedupRunId: "dedup-api-1",
        dedupStatus: "failed",
      });

      (env as { EVENT_OUTBOX_STRICT: boolean }).EVENT_OUTBOX_STRICT = true;
      enqueueSpy.mockRejectedValueOnce(new Error("outbox_strict_fail"));
      await expect(
        requestDedupRunFromContentApplication({
          runId: "run-manual-1",
          days: 99,
          trigger: "manual",
          runner: { runRecent: vi.fn() },
        }),
      ).rejects.toThrow(/outbox_strict_fail/);
    } finally {
      (env as { EVENT_OUTBOX_STRICT: boolean }).EVENT_OUTBOX_STRICT = prevStrict;
    }

    const createdArticles: Array<{ topic: Topic; status: ArticleStatus }> = [];
    const tagBySource: Record<string, string[]> = {
      "507f1f77bcf86cd799439001": ["av"],
      "507f1f77bcf86cd799439002": ["ota"],
      "507f1f77bcf86cd799439003": ["bms"],
      "507f1f77bcf86cd799439004": ["battery"],
      "507f1f77bcf86cd799439005": ["sdv"],
      "507f1f77bcf86cd799439006": ["ev"],
      "507f1f77bcf86cd799439007": ["misc"],
    };
    const normRes = await runContentNormalizationApplication({
      runId: "run-norm-topics",
      canonicalDomain: (url) => new URL(url).hostname,
      persistence: {
        listRawItemsByRunId: vi.fn(async () =>
          Object.keys(tagBySource).map((sourceId, idx) => ({
            id: `507f1f77bcf86cd79943910${idx + 1}`,
            sourceId,
            title: `EV News Title ${idx + 1}`,
            url: `https://example.com/news/${idx + 1}`,
            normalizedUrl: `https://example.com/news/${idx + 1}`,
            publishedAt: new Date("2026-12-30T10:00:00.000Z"),
            author: null,
            summary: "Summary",
            rawPayload: idx === 6
              ? { signal: { accepted: false, skipReason: "low_signal", signalScore: 0.1, minSignalScore: 0.5 } }
              : null,
          })),
        ),
        loadSource: vi.fn(async (sourceId: string) => ({ id: sourceId, tags: tagBySource[sourceId] ?? [] })),
        createArticle: vi.fn(async (article) => {
          createdArticles.push({ topic: article.topic, status: article.status });
        }),
      },
    });
    expect(normRes.created).toBe(7);
    expect(normRes.accepted).toBe(6);
    expect(normRes.rejected).toBe(1);
    expect(createdArticles.map((a) => a.topic)).toEqual([
      Topic.AV,
      Topic.VEHICLE_SOFTWARE,
      Topic.BMS,
      Topic.BATTERY,
      Topic.SDV,
      Topic.EV,
      Topic.OTHER,
    ]);

    const emptyEnrich = await runContentEnrichmentApplication({
      runId: "run-empty",
      limit: 5,
      concurrency: 2,
      persistence: {
        listArticlesForEnrichment: vi.fn(async () => []),
        countArticlesStillMissingEnrichment: vi.fn(async () => 0),
      },
      enricher: { enrichArticle: vi.fn() },
    });
    expect(emptyEnrich).toEqual({ attempted: 0, enriched: 0, missingAfter: 0 });

    const enrichedIds: string[] = [];
    const filledEnrich = await runContentEnrichmentApplication({
      runId: "run-filled",
      limit: 5,
      concurrency: 2,
      persistence: {
        listArticlesForEnrichment: vi.fn(async () => [{ id: "a1" }, { id: "a2" }, { id: "a3" }]),
        countArticlesStillMissingEnrichment: vi.fn(async () => 1),
      },
      enricher: {
        enrichArticle: vi.fn(async (id: string) => {
          enrichedIds.push(id);
        }),
      },
    });
    expect(filledEnrich).toEqual({ attempted: 3, enriched: 3, missingAfter: 1 });
    expect(enrichedIds.sort()).toEqual(["a1", "a2", "a3"]);

    await expect(
      transitionArticleStatus({
        articleId: "507f1f77bcf86cd799439999",
        toStatus: ArticleStatus.selected,
        reason: "test",
        persistence: {
          loadArticleStatus: vi.fn(async () => null),
          persistArticleStatus: vi.fn(),
        },
      }),
    ).rejects.toThrow(/Article not found/i);
  });

  it("persists explicit schemaVersion and aggregateVersion on dedup_runs.events in DedupRunEventSchema, DedupEngineService, and DedupEngineMongoRepository", async () => {
    const eventsPath = DedupRunModel.schema.path("events") as unknown as {
      schema?: { path: (field: string) => unknown };
    };
    expect(eventsPath?.schema?.path("schemaVersion")).toBeTruthy();
    expect(eventsPath?.schema?.path("aggregateVersion")).toBeTruthy();

    let capturedUpdate: Record<string, unknown> | null = null;
    const now = new Date("2026-12-30T16:00:00.000Z");
    vi.spyOn(DedupRunModel, "findOneAndUpdate").mockImplementation(((_filter: unknown, update: Record<string, unknown>) => {
      capturedUpdate = update;
      return {
        lean: vi.fn(async () => ({
          runId: "dedup-den210-1",
          status: "success",
          trigger: "manual",
          days: 3,
          cutoffAt: now,
          startedAt: now,
          finishedAt: now,
          candidateCount: 0,
          clusterCount: 0,
          duplicatesCount: 0,
          error: null,
          createdAt: now,
          updatedAt: now,
        })),
      };
    }) as never);

    const mongoRepo = new DedupEngineMongoRepository();
    await mongoRepo.persistRun({
      summary: {
        runId: "dedup-den210-1",
        status: "success",
        trigger: "manual",
        days: 3,
        cutoffIso: now.toISOString(),
        startedAt: now.toISOString(),
        finishedAt: now.toISOString(),
        candidateCount: 0,
        clusterCount: 0,
        duplicatesCount: 0,
        error: null,
      },
      candidates: [],
      clusters: [],
      events: [
        {
          eventId: "dedup-evt-den210-1",
          idempotencyKey: "dedup-evt-den210-1",
          topic: "dedup.run.completed",
          aggregateId: "dedup-den210-1",
          correlationId: "dedup-den210-1",
          schemaVersion: 1,
          aggregateVersion: null,
          version: 1,
          payload: { runId: "dedup-den210-1" },
          occurredAt: now.toISOString(),
        },
      ],
    });
    const persistedEvents = ((capturedUpdate as { $set?: { events?: Array<Record<string, unknown>> } } | null)?.$set?.events) ?? [];
    expect(persistedEvents).toHaveLength(1);
    expect(persistedEvents[0]).toMatchObject({
      eventId: "dedup-evt-den210-1",
      schemaVersion: 1,
      aggregateVersion: null,
      version: 1,
    });

    const recordedServiceEvents: Array<Record<string, unknown>> = [];
    const gateway: DedupArticleGateway = {
      listRawArticlesSince: vi.fn(async () => []),
      persistClusters: vi.fn(async () => ({ duplicatesCount: 0 })),
    };
    const fakeRepo = {
      getSchemaDescriptor: () => mongoRepo.getSchemaDescriptor(),
      getStats: vi.fn(),
      getLatestRun: vi.fn(),
      persistRun: vi.fn(async (input: { summary: Record<string, unknown>; events: Array<Record<string, unknown>> }) => {
        recordedServiceEvents.push(...input.events);
        return { ...input.summary, createdAt: now.toISOString(), updatedAt: now.toISOString() };
      }),
    };
    const service = new DedupEngineService(gateway, fakeRepo as never);
    await service.runRecent(3, { trigger: "manual" });
    expect(recordedServiceEvents.length).toBeGreaterThanOrEqual(1);
    for (const ev of recordedServiceEvents) {
      expect(ev.schemaVersion).toBe(1);
      expect(ev.aggregateVersion).toBeNull();
    }

    const failedEvents: Array<Record<string, unknown>> = [];
    const failingGateway: DedupArticleGateway = {
      listRawArticlesSince: vi.fn(async () => {
        throw new Error("dedup_db_down");
      }),
      persistClusters: vi.fn(),
    };
    const failRepo = {
      ...fakeRepo,
      persistRun: vi.fn(async (input: { summary: Record<string, unknown>; events: Array<Record<string, unknown>> }) => {
        failedEvents.push(...input.events);
        return { ...input.summary, createdAt: now.toISOString(), updatedAt: now.toISOString() };
      }),
    };
    const failingService = new DedupEngineService(failingGateway, failRepo as never);
    await expect(failingService.runRecent(2, { trigger: "api" })).rejects.toThrow(/dedup_db_down/);
    expect(failedEvents.length).toBeGreaterThanOrEqual(1);
    for (const ev of failedEvents) {
      expect(ev.schemaVersion).toBe(1);
      expect(ev.aggregateVersion).toBeNull();
    }
  });

  it("registers all 4 scheduler topics in contractRegistry and emits explicit schemaVersion and aggregateVersion on scheduler events", async () => {
    const schedulerTopics = [
      "scheduler.command.dispatched",
      "scheduler.job.completed",
      "scheduler.job.skipped",
      "scheduler.job.failed",
    ] as const;

    for (const topic of schedulerTopics) {
      expect(getEventContract(topic)).toMatchObject({
        topic,
        producer: "scheduler",
        legacyVersionSemantics: "schema_version",
        currentSchemaVersion: 1,
        aggregateVersionRequired: false,
      });
    }

    vi.resetModules();
    const newsCycleMock = vi.fn(async () => ({ skipped: false, reason: null as string | null }));
    vi.doMock("../src/services/newsSources/worker.js", () => ({
      runConfiguredNewsSourceWorkerCycle: newsCycleMock,
    }));
    vi.doMock("../src/services/pipeline.js", () => ({
      runPipeline: vi.fn(async () => undefined),
    }));
    vi.doMock("../src/services/cpoPricingEngine/pipelineSourcesRunner.js", () => ({
      runCpoPipelineFromSourceConfigs: vi.fn(async () => ({ skipped: true, message: "no_enabled_sources" })),
    }));
    try {
      const scheduler = await import("../src/services/scheduler.js");
      const seen: Array<{ topic: string; schemaVersion: number; aggregateVersion: number | null }> = [];
      const record = (ev: { topic: string; schemaVersion: number; aggregateVersion: number | null }) => {
        seen.push({ topic: ev.topic, schemaVersion: ev.schemaVersion, aggregateVersion: ev.aggregateVersion });
      };
      const stop1 = scheduler.onSchedulerEvent("scheduler.command.dispatched", record);
      const stop2 = scheduler.onSchedulerEvent("scheduler.job.completed", record);
      const stop3 = scheduler.onSchedulerEvent("scheduler.job.skipped", record);
      const stop4 = scheduler.onSchedulerEvent("scheduler.job.failed", record);
      const stopThrowing = scheduler.onSchedulerEvent("scheduler.job.completed", () => {
        throw new Error("listener_error_isolated");
      });
      try {
        // 1. Completed event (+ throwing listener isolation)
        await scheduler.dispatchSchedulerJobNow("news_sources_poll");
        // 2. Skipped event (CPO skipped + disabled cron trigger)
        const skippedRes = await scheduler.dispatchSchedulerJobNow("cpo_sources_hourly");
        expect(skippedRes.skipped).toBe(true);
        const disabledCronRes = await scheduler.dispatchSchedulerJobNow("news_sources_poll", { trigger: "cron" });
        expect(disabledCronRes.skipped).toBe(true);
        expect(disabledCronRes.reason).toBe("disabled");
        // 3. Failed event
        newsCycleMock.mockRejectedValueOnce(new Error("worker_boom"));
        await expect(scheduler.dispatchSchedulerJobNow("news_sources_poll")).rejects.toThrow(/worker_boom/);
        // 4. Status, journal listing, and unknown job / empty cron validation
        const status = scheduler.schedulerStatus();
        expect(status.timezone).toBe("UTC");
        expect(scheduler.listSchedulerEvents().length).toBeGreaterThanOrEqual(4);
        expect(scheduler.listSchedulerEvents("news_sources_poll").length).toBeGreaterThanOrEqual(2);
        expect(() => scheduler.updateSchedulerJob("unknown_job" as never, { enabled: false })).toThrow(/Unknown scheduler job/i);
        expect(() => scheduler.updateSchedulerJob("cpo_sources_hourly", { expression: "   " })).toThrow(/cannot be empty/i);
        await expect(scheduler.dispatchSchedulerJobNow("unknown_job" as never)).rejects.toThrow(/Unknown scheduler job/i);
      } finally {
        stop1();
        stop2();
        stop3();
        stop4();
        stopThrowing();
        scheduler.stopScheduler();
      }
      const seenTopics = new Set(seen.map((ev) => ev.topic));
      expect(seenTopics).toEqual(new Set(schedulerTopics));
      for (const ev of seen) {
        expect(ev.schemaVersion).toBe(1);
        expect(ev.aggregateVersion).toBeNull();
      }
    } finally {
      vi.doUnmock("../src/services/newsSources/worker.js");
      vi.doUnmock("../src/services/pipeline.js");
      vi.doUnmock("../src/services/cpoPricingEngine/pipelineSourcesRunner.js");
      vi.resetModules();
    }
  });

  it("fails closed in EventOutboxRepository.enqueue() on invalid registered envelopes and preserves large aggregateVersion (> 1_000_000)", async () => {
    const createSpy = vi.spyOn(EventOutboxModel, "create").mockResolvedValue({} as never);
    const repo = new EventOutboxRepository();

    // 1. Conflicting version vs aggregateVersion on registered catalog topic
    await expect(
      repo.enqueue({
        eventId: "cat-conflict-outbox-1",
        id: "cat-conflict-outbox-1",
        idempotencyKey: "cat-conflict-outbox-1",
        topic: "catalog.product.changed",
        key: "prod-1",
        aggregateId: "prod-1",
        correlationId: "corr-1",
        schemaVersion: 1,
        aggregateVersion: 4,
        version: 99,
        offset: 4,
        occurredAt: "2026-12-30T16:10:00.000Z",
        publishedAt: "2026-12-30T16:10:00.000Z",
        payload: { productId: "prod-1" },
      }),
    ).rejects.toMatchObject({ code: "AMBIGUOUS_LEGACY_VERSION" });
    expect(createSpy).not.toHaveBeenCalled();

    // 2. Unsupported schemaVersion on registered ingestion topic
    await expect(
      repo.enqueue({
        eventId: "ing-bad-schema-outbox-1",
        id: "ing-bad-schema-outbox-1",
        idempotencyKey: "ing-bad-schema-outbox-1",
        topic: "news.raw.ingested",
        key: "src-1",
        aggregateId: "raw-1",
        correlationId: "run-1",
        schemaVersion: 99,
        aggregateVersion: null,
        version: 99,
        offset: 1,
        occurredAt: "2026-12-30T16:11:00.000Z",
        publishedAt: "2026-12-30T16:11:00.000Z",
        payload: { runId: "run-1" },
      }),
    ).rejects.toMatchObject({ code: "INVALID_SCHEMA_VERSION" });
    expect(createSpy).not.toHaveBeenCalled();

    // 3. Missing required aggregateVersion on catalog.product.changed
    await expect(
      repo.enqueue({
        eventId: "cat-null-agg-outbox-1",
        id: "cat-null-agg-outbox-1",
        idempotencyKey: "cat-null-agg-outbox-1",
        topic: "catalog.product.changed",
        key: "prod-1",
        aggregateId: "prod-1",
        correlationId: "corr-1",
        schemaVersion: 1,
        aggregateVersion: null,
        version: 1,
        offset: 1,
        occurredAt: "2026-12-30T16:12:00.000Z",
        publishedAt: "2026-12-30T16:12:00.000Z",
        payload: { productId: "prod-1" },
      }),
    ).rejects.toMatchObject({ code: "INVALID_AGGREGATE_VERSION" });
    expect(createSpy).not.toHaveBeenCalled();

    // 4. Legacy-only envelope rejected in strict mode, while explicit canonical envelope succeeds
    const prevMode = env.EVENT_ENVELOPE_VERSION_MODE;
    try {
      (env as { EVENT_ENVELOPE_VERSION_MODE: "overlap" | "strict" }).EVENT_ENVELOPE_VERSION_MODE = "strict";
      await expect(
        repo.enqueue({
          eventId: "cat-legacy-strict-outbox-1",
          id: "cat-legacy-strict-outbox-1",
          idempotencyKey: "cat-legacy-strict-outbox-1",
          topic: "catalog.product.changed",
          key: "prod-1",
          aggregateId: "prod-1",
          correlationId: "corr-1",
          version: 4,
          offset: 4,
          occurredAt: "2026-12-30T16:13:00.000Z",
          publishedAt: "2026-12-30T16:13:00.000Z",
          payload: { productId: "prod-1" },
        }),
      ).rejects.toMatchObject({ code: "LEGACY_VERSION_DEPRECATED" });
      expect(createSpy).not.toHaveBeenCalled();

      // Explicit canonical envelope with high aggregateVersion (> 1_000_000) succeeds in strict mode without truncation
      const highAggEnvelope = createCanonicalEventEnvelope({
        topic: "catalog.product.changed",
        key: "prod-high-agg",
        aggregateId: "prod-high-agg",
        correlationId: "corr-high",
        schemaVersion: 1,
        aggregateVersion: 1_500_000,
        offset: 1_500_000,
        occurredAt: "2026-12-30T16:14:00.000Z",
        payload: { productId: "prod-high-agg" },
      });
      expect(await repo.enqueue(highAggEnvelope, { source: "catalog.broker_publisher" })).toBe(true);
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          topic: "catalog.product.changed",
          schemaVersion: 1,
          aggregateVersion: 1_500_000,
          version: 1_500_000,
        }),
      );
    } finally {
      (env as { EVENT_ENVELOPE_VERSION_MODE: "overlap" | "strict" }).EVENT_ENVELOPE_VERSION_MODE = prevMode;
    }
  });

  it("fails closed in CatalogEventBrokerPublisher on invalid aggregateVersion and verifies overlap vs strict wire headers", async () => {
    const publishedMessages: EventBrokerMessage[] = [];
    const broker: EventBrokerPublisher = {
      provider: "kafka",
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(async () => undefined),
      publish: vi.fn(async (msg) => {
        publishedMessages.push(msg);
      }),
      close: vi.fn(async () => undefined),
    };
    const decision: EventBrokerRoutingDecision = {
      topic: "catalog.product.changed",
      selectedProvider: "kafka",
      recommendedProvider: "kafka",
      reason: "policy:kafka",
      warning: null,
    };
    const publisher = new CatalogEventBrokerPublisher(() => ({ publisher: broker, decision }));

    for (const invalidVersion of [0, -3, 1.5, Number.NaN]) {
      await expect(
        publisher.publish({
          deliveryId: "dlv-bad",
          id: "cat-bad",
          aggregateId: "prod-bad",
          aggregateVersion: invalidVersion,
          eventType: "catalog.product.changed",
          payload: { productId: "prod-bad" },
          attempts: 1,
          occurredAt: "2026-12-30T16:20:00.000Z",
        }),
      ).rejects.toMatchObject({ code: "INVALID_AGGREGATE_VERSION" });
    }
    expect(publishedMessages).toHaveLength(0);

    // Exercise serializeEnvelopeForWire in both overlap and strict modes with & without aggregateVersion/source/extraHeaders
    const ingEnv = createCanonicalEventEnvelope({
      topic: "news.raw.ingested",
      key: "src-wire",
      offset: 2,
      schemaVersion: 1,
      aggregateVersion: null,
      occurredAt: "2026-12-30T16:21:00.000Z",
      payload: { runId: "run-wire" },
    });
    const overlapWire = serializeEnvelopeForWire(ingEnv, {
      mode: "overlap",
      source: "pipeline.ingestion",
      extraHeaders: { traceId: "tr-1" },
    });
    expect(overlapWire.payload.version).toBe(1);
    expect(overlapWire.headers).toMatchObject({
      schemaVersion: "1",
      version: "1",
      envelopeVersionMode: "overlap",
      source: "pipeline.ingestion",
      traceId: "tr-1",
    });
    expect("aggregateVersion" in overlapWire.headers).toBe(false);

    const catEnv = createCanonicalEventEnvelope({
      topic: "catalog.product.changed",
      key: "prod-wire",
      offset: 12,
      schemaVersion: 1,
      aggregateVersion: 12,
      occurredAt: "2026-12-30T16:22:00.000Z",
      payload: { productId: "prod-wire" },
    });
    const strictWire = serializeEnvelopeForWire(catEnv, { mode: "strict" });
    expect("version" in strictWire.payload).toBe(false);
    expect("version" in strictWire.headers).toBe(false);
    expect(strictWire.headers).toMatchObject({
      schemaVersion: "1",
      aggregateVersion: "12",
      envelopeVersionMode: "strict",
    });
  });
});
