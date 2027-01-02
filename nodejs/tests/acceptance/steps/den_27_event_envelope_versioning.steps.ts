import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  assertExternalConsumerAdmission,
  EventEnvelopeContractError,
  listEventContracts,
  translateLegacyEventEnvelope,
  type EventEnvelopeContractErrorCode,
  type ExternalConsumerAdmissionReceipt,
  type TranslatedEventEnvelopeResult,
} from "../../../src/services/eventing/contractRegistry.js";
import {
  createCanonicalEventEnvelope,
  type CanonicalEventEnvelope,
} from "../../../src/services/eventing/envelope.js";
import {
  EventOutboxDispatcher,
  type EventOutboxItem,
  type EventOutboxRepository,
} from "../../../src/services/eventing/outbox.js";
import { env } from "../../../src/config/env.js";
import { CatalogEventBrokerPublisher } from "../../../src/services/catalog/brokerPublisher.js";
import type { EventBrokerMessage, EventBrokerPublisher, EventBrokerRoutingDecision } from "../../../src/services/eventing/broker.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type CompatibilityFixtureCorpus = {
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
    expectedErrorCode: EventEnvelopeContractErrorCode;
    input: Record<string, unknown>;
  }>;
};

type Den27State = {
  fixtures: CompatibilityFixtureCorpus | null;
  catalogPublishedMessage: EventBrokerMessage | null;
  ingestionEnvelope: CanonicalEventEnvelope<Record<string, unknown>, string> | null;
  translatedFixtureResults: Array<{
    id: string;
    result: TranslatedEventEnvelopeResult<unknown, string>;
    expected: CompatibilityFixtureCorpus["legacyTranslationCases"][number]["expected"];
  }>;
  strictWirePayload: Record<string, unknown> | null;
  strictWireHeaders: Record<string, string> | null;
  admissionReceipt: ExternalConsumerAdmissionReceipt | null;
  recordedOutboxEntries: Map<string, CanonicalEventEnvelope<unknown, string>>;
  rejectedErrorCodes: EventEnvelopeContractErrorCode[];
  unreadyAdmissionDenied: boolean;
  firstCatalogTranslation: TranslatedEventEnvelopeResult<unknown, string> | null;
  secondCatalogTranslation: TranslatedEventEnvelopeResult<unknown, string> | null;
  firstIngestionTranslation: TranslatedEventEnvelopeResult<unknown, string> | null;
  secondIngestionTranslation: TranslatedEventEnvelopeResult<unknown, string> | null;
  outboxDuplicateRejectedCount: number;
};

const states = new WeakMap<DenAcceptanceWorld, Den27State>();

function getState(world: DenAcceptanceWorld): Den27State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den27State = {
    fixtures: null,
    catalogPublishedMessage: null,
    ingestionEnvelope: null,
    translatedFixtureResults: [],
    strictWirePayload: null,
    strictWireHeaders: null,
    admissionReceipt: null,
    recordedOutboxEntries: new Map(),
    rejectedErrorCodes: [],
    unreadyAdmissionDenied: false,
    firstCatalogTranslation: null,
    secondCatalogTranslation: null,
    firstIngestionTranslation: null,
    secondIngestionTranslation: null,
    outboxDuplicateRejectedCount: 0,
  };
  states.set(world, created);
  return created;
}

function loadFixtures(): CompatibilityFixtureCorpus {
  const candidatePaths = [
    path.resolve(process.cwd(), "tests/fixtures/eventing/envelopeCompatibilityFixtures.v1.json"),
    path.resolve(process.cwd(), "nodejs/tests/fixtures/eventing/envelopeCompatibilityFixtures.v1.json"),
  ];
  const filePath = candidatePaths.find((candidate) => fs.existsSync(candidate));
  assert.ok(filePath, "compatibility fixture corpus must exist");
  return JSON.parse(fs.readFileSync(filePath, "utf-8")) as CompatibilityFixtureCorpus;
}

Given(
  "the ADR-0001 event contract registry is loaded with compatibility fixtures for all registered producers",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    state.fixtures = loadFixtures();
    const contracts = listEventContracts();
    assert.ok(contracts.length >= 18, "all active event topics must be registered");
    assert.ok(state.fixtures.legacyTranslationCases.length >= 18, "every registered topic must have a compatibility fixture");
  },
);

When(
  "producers emit catalog product version 4 and ingestion contract version 1 events and legacy fixtures are translated in overlap mode",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.fixtures);

    const broker: EventBrokerPublisher = {
      provider: "kafka",
      async connect() {},
      async checkReadiness() {},
      async publish(message) {
        state.catalogPublishedMessage = message;
      },
      async close() {},
    };
    const decision: EventBrokerRoutingDecision = {
      topic: "catalog.product.changed",
      selectedProvider: "kafka",
      recommendedProvider: "kafka",
      reason: "policy:kafka_for_realtime_streaming_and_replayable_data",
      warning: null,
    };
    const publisher = new CatalogEventBrokerPublisher(() => ({ publisher: broker, decision }));
    await publisher.publish({
      deliveryId: "dlv-bdd-4",
      id: "cat-evt-bdd-4",
      aggregateId: "prod-ev-4",
      aggregateVersion: 4,
      eventType: "catalog.product.changed",
      payload: { productId: "prod-ev-4", reason: "price_updated" },
      attempts: 1,
      occurredAt: "2026-12-30T11:00:00.000Z",
    });

    state.ingestionEnvelope = createCanonicalEventEnvelope({
      topic: "news.raw.ingested",
      key: "src-bdd-1",
      aggregateId: "raw-bdd-1",
      correlationId: "run-bdd-1",
      schemaVersion: 1,
      aggregateVersion: null,
      offset: 1,
      occurredAt: "2026-12-30T11:00:00.000Z",
      payload: { runId: "run-bdd-1", rawItemId: "raw-bdd-1", contractVersion: 1 },
    });

    state.translatedFixtureResults = state.fixtures.legacyTranslationCases.map((fixture) => ({
      id: fixture.id,
      result: translateLegacyEventEnvelope(fixture.legacyEnvelope, { mode: "overlap" }),
      expected: fixture.expected,
    }));

    const dispatchedMessages: EventBrokerMessage[] = [];
    const strictBroker: EventBrokerPublisher = {
      provider: "kafka",
      async connect() {},
      async checkReadiness() {},
      async publish(message) {
        dispatchedMessages.push(message);
      },
      async close() {},
    };
    const outboxItem: EventOutboxItem<Record<string, unknown>> = {
      ...state.ingestionEnvelope,
      source: "pipeline.ingestion",
      attempts: 1,
      maxAttempts: 5,
      status: "processing",
      nextAttemptAt: state.ingestionEnvelope.occurredAt,
      claimedBy: "bdd-worker",
      claimedAt: state.ingestionEnvelope.occurredAt,
      dispatchedAt: null,
      lastError: null,
      createdAt: state.ingestionEnvelope.occurredAt,
      updatedAt: state.ingestionEnvelope.occurredAt,
    };
    const fakeRepo = {
      async claimBatch() {
        return [outboxItem];
      },
      async markDispatched() {
        return { ...outboxItem, status: "dispatched" as const, dispatchedAt: "2026-12-30T11:01:00.000Z" };
      },
      async upsertConsumerOffset() {},
      async recordDispatchRun() {},
    } as unknown as EventOutboxRepository;

    const prevMode = env.EVENT_ENVELOPE_VERSION_MODE;
    try {
      (env as { EVENT_ENVELOPE_VERSION_MODE: "overlap" | "strict" }).EVENT_ENVELOPE_VERSION_MODE = "strict";
      const dispatcher = new EventOutboxDispatcher(fakeRepo, strictBroker, { enabled: true });
      const dispatchResult = await dispatcher.dispatchOnce();
      assert.equal(dispatchResult.dispatched, 1);
      assert.equal(dispatchedMessages.length, 1);
      state.strictWirePayload = dispatchedMessages[0].payload as Record<string, unknown>;
      state.strictWireHeaders = dispatchedMessages[0].headers ?? null;
    } finally {
      (env as { EVENT_ENVELOPE_VERSION_MODE: "overlap" | "strict" }).EVENT_ENVELOPE_VERSION_MODE = prevMode;
    }

    state.admissionReceipt = assertExternalConsumerAdmission({
      consumerId: "daily-ev-news-serverless-go",
      topics: ["catalog.product.changed", "news.raw.ingested", "ingestion.completed"],
      supportsExplicitVersions: true,
      mode: "strict",
    });
  },
);

Then(
  "catalog events carry schemaVersion 1 with aggregateVersion 4 and non-aggregate events carry schemaVersion 1 with null aggregateVersion",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.catalogPublishedMessage);
    const catalogPayload = state.catalogPublishedMessage.payload as Record<string, unknown>;
    assert.equal(catalogPayload.schemaVersion, 1);
    assert.equal(catalogPayload.aggregateVersion, 4);
    assert.equal(state.catalogPublishedMessage.headers?.schemaVersion, "1");
    assert.equal(state.catalogPublishedMessage.headers?.aggregateVersion, "4");

    assert.ok(state.ingestionEnvelope);
    assert.equal(state.ingestionEnvelope.schemaVersion, 1);
    assert.equal(state.ingestionEnvelope.aggregateVersion, null);

    for (const item of state.translatedFixtureResults) {
      assert.equal(item.result.envelope.schemaVersion, item.expected.schemaVersion, `${item.id}: schemaVersion`);
      assert.equal(item.result.envelope.aggregateVersion, item.expected.aggregateVersion, `${item.id}: aggregateVersion`);
      assert.equal(item.result.envelope.version, item.expected.overlapLegacyVersion, `${item.id}: overlap version alias`);
      assert.equal(item.result.translatedFromLegacy, item.expected.translatedFromLegacy, `${item.id}: translatedFromLegacy`);
    }
  },
);

Then(
  "wire serialization omits the deprecated version field in strict mode and admits external consumers that declare explicit version support",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.strictWirePayload);
    assert.ok(state.strictWireHeaders);
    assert.equal(state.strictWirePayload.schemaVersion, 1);
    assert.equal(state.strictWirePayload.aggregateVersion, null);
    assert.equal("version" in state.strictWirePayload, false);
    assert.equal("version" in state.strictWireHeaders, false);
    assert.equal(state.strictWireHeaders.schemaVersion, "1");
    assert.equal(state.strictWireHeaders.envelopeVersionMode, "strict");

    assert.ok(state.admissionReceipt);
    assert.equal(state.admissionReceipt.admitted, true);
    assert.equal(state.admissionReceipt.consumerId, "daily-ev-news-serverless-go");
    assert.deepEqual(state.admissionReceipt.requiredFields, ["schemaVersion", "aggregateVersion"]);
  },
);

Given("an outbox repository with zero recorded events and strict envelope enforcement configured", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.fixtures = loadFixtures();
  state.recordedOutboxEntries = new Map();
  state.rejectedErrorCodes = [];
  state.unreadyAdmissionDenied = false;
});

When(
  "invalid envelopes with conflicting legacy versions, missing catalog aggregateVersion, unregistered topics, or legacy-only payloads in strict mode are submitted",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.fixtures);
    for (const negativeCase of state.fixtures.negativeRejectionCases) {
      try {
        const translated = translateLegacyEventEnvelope(negativeCase.input, { mode: negativeCase.mode });
        state.recordedOutboxEntries.set(
          `${translated.envelope.topic}::${translated.envelope.idempotencyKey}`,
          translated.envelope,
        );
      } catch (error) {
        assert.ok(error instanceof EventEnvelopeContractError, `${negativeCase.id}: must throw EventEnvelopeContractError`);
        assert.equal(error.code, negativeCase.expectedErrorCode, `${negativeCase.id}: expected ${negativeCase.expectedErrorCode}`);
        state.rejectedErrorCodes.push(error.code);
      }
    }

    try {
      assertExternalConsumerAdmission({
        consumerId: "legacy-external-consumer",
        topics: ["catalog.product.changed"],
        supportsExplicitVersions: false,
        mode: "strict",
      });
    } catch (error) {
      assert.ok(error instanceof EventEnvelopeContractError);
      assert.equal(error.code, "EXTERNAL_CONSUMER_ADMISSION_DENIED");
      state.unreadyAdmissionDenied = true;
    }
  },
);

Then("every invalid envelope is rejected with an explicit EventEnvelopeContractError code", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.fixtures);
  assert.equal(state.rejectedErrorCodes.length, state.fixtures.negativeRejectionCases.length);
  assert.ok(state.rejectedErrorCodes.includes("AMBIGUOUS_LEGACY_VERSION"));
  assert.ok(state.rejectedErrorCodes.includes("INVALID_AGGREGATE_VERSION"));
  assert.ok(state.rejectedErrorCodes.includes("UNKNOWN_EVENT_TOPIC"));
  assert.ok(state.rejectedErrorCodes.includes("LEGACY_VERSION_DEPRECATED"));
});

Then("zero partial outbox documents are written and unready external consumers are denied admission", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.recordedOutboxEntries.size, 0);
  assert.equal(state.unreadyAdmissionDenied, true);
});

Given(
  "a legacy catalog event at version 7 and a legacy ingestion event at version 1 translated into canonical envelopes",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    state.fixtures = loadFixtures();
    state.recordedOutboxEntries = new Map();
    state.outboxDuplicateRejectedCount = 0;

    const catalogFixture = state.fixtures.legacyTranslationCases.find((item) => item.id === "catalog-product-changed-legacy-agg-v7");
    const ingestionFixture = state.fixtures.legacyTranslationCases.find((item) => item.id === "ingestion-raw-ingested-legacy-schema-v1");
    assert.ok(catalogFixture);
    assert.ok(ingestionFixture);

    state.firstCatalogTranslation = translateLegacyEventEnvelope(catalogFixture.legacyEnvelope, { mode: "overlap" });
    state.firstIngestionTranslation = translateLegacyEventEnvelope(ingestionFixture.legacyEnvelope, { mode: "overlap" });

    for (const translated of [state.firstCatalogTranslation, state.firstIngestionTranslation]) {
      const uniqueKey = `${translated.envelope.topic}::${translated.envelope.idempotencyKey}`;
      state.recordedOutboxEntries.set(uniqueKey, translated.envelope);
    }
  },
);

When(
  "each translated envelope is re-translated and enqueued to the outbox a second time with the same idempotency key",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.firstCatalogTranslation);
    assert.ok(state.firstIngestionTranslation);

    state.secondCatalogTranslation = translateLegacyEventEnvelope(state.firstCatalogTranslation.envelope, { mode: "overlap" });
    state.secondIngestionTranslation = translateLegacyEventEnvelope(state.firstIngestionTranslation.envelope, { mode: "overlap" });

    for (const translated of [state.secondCatalogTranslation, state.secondIngestionTranslation]) {
      const uniqueKey = `${translated.envelope.topic}::${translated.envelope.idempotencyKey}`;
      if (state.recordedOutboxEntries.has(uniqueKey)) {
        state.outboxDuplicateRejectedCount += 1;
      } else {
        state.recordedOutboxEntries.set(uniqueKey, translated.envelope);
      }
    }
  },
);

Then(
  "both runs yield identical schemaVersion, aggregateVersion, eventId, and idempotencyKey without duplicate outbox entries",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.firstCatalogTranslation && state.secondCatalogTranslation);
    assert.ok(state.firstIngestionTranslation && state.secondIngestionTranslation);

    assert.deepEqual(state.secondCatalogTranslation.envelope, state.firstCatalogTranslation.envelope);
    assert.equal(state.secondCatalogTranslation.translatedFromLegacy, false);
    assert.equal(state.secondCatalogTranslation.envelope.schemaVersion, 1);
    assert.equal(state.secondCatalogTranslation.envelope.aggregateVersion, 7);

    assert.deepEqual(state.secondIngestionTranslation.envelope, state.firstIngestionTranslation.envelope);
    assert.equal(state.secondIngestionTranslation.translatedFromLegacy, false);
    assert.equal(state.secondIngestionTranslation.envelope.schemaVersion, 1);
    assert.equal(state.secondIngestionTranslation.envelope.aggregateVersion, null);

    assert.equal(state.recordedOutboxEntries.size, 2);
    assert.equal(state.outboxDuplicateRejectedCount, 2);
  },
);
