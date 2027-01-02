export const EVENT_ENVELOPE_VERSION_MODES = ["overlap", "strict"] as const;
export type EventEnvelopeVersionMode = (typeof EVENT_ENVELOPE_VERSION_MODES)[number];

export type LegacyVersionSemantics = "schema_version" | "aggregate_version";

export type EventEnvelopeContractErrorCode =
  | "UNKNOWN_EVENT_TOPIC"
  | "AMBIGUOUS_LEGACY_VERSION"
  | "INVALID_SCHEMA_VERSION"
  | "INVALID_AGGREGATE_VERSION"
  | "LEGACY_VERSION_DEPRECATED"
  | "INVALID_ENVELOPE_METADATA"
  | "EXTERNAL_CONSUMER_ADMISSION_DENIED";

export class EventEnvelopeContractError extends Error {
  readonly code: EventEnvelopeContractErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: EventEnvelopeContractErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "EventEnvelopeContractError";
    this.code = code;
    this.details = details;
  }
}

export interface CanonicalEventEnvelope<
  TPayload,
  TTopic extends string = string,
> {
  eventId: string;
  idempotencyKey: string;
  topic: TTopic;
  key: string;
  aggregateId: string;
  correlationId: string;
  schemaVersion: number;
  aggregateVersion: number | null;
  /** @deprecated Overlap-period alias retained for legacy Node consumers; use schemaVersion and aggregateVersion. */
  version: number;
  payload: TPayload;
  offset: number;
  occurredAt: string;
  // Backward compatibility aliases for existing consumers.
  id: string;
  publishedAt: string;
}

export interface EventContractDescriptor {
  readonly topic: string;
  readonly producer: string;
  readonly aggregateType: string;
  readonly legacyVersionSemantics: LegacyVersionSemantics;
  readonly currentSchemaVersion: number;
  readonly supportedSchemaVersions: readonly number[];
  readonly aggregateVersionRequired: boolean;
  readonly deprecationStage: "overlap" | "deprecated_legacy_version" | "retired";
  readonly externalConsumerAdmission: "ready" | "requires_explicit_versions";
}

export interface EventEnvelopeOverlapStatus {
  mode: EventEnvelopeVersionMode;
  sunsetAt: string;
  legacyAliasEmitted: boolean;
  legacyAccepted: boolean;
  sunsetExceeded: boolean;
}

export interface TranslateEventEnvelopeOptions {
  mode?: EventEnvelopeVersionMode;
  contractOverride?: EventContractDescriptor | null;
}

export interface TranslatedEventEnvelopeResult<
  TPayload = unknown,
  TTopic extends string = string,
> {
  envelope: CanonicalEventEnvelope<TPayload, TTopic>;
  translatedFromLegacy: boolean;
  legacySemanticsApplied: LegacyVersionSemantics | null;
  contract: EventContractDescriptor;
  deprecationWarning: string | null;
}

export interface ExternalConsumerAdmissionRequest {
  consumerId: string;
  topics: readonly string[];
  supportsExplicitVersions: boolean;
  mode?: EventEnvelopeVersionMode;
}

export interface ExternalConsumerAdmissionReceipt {
  admitted: true;
  consumerId: string;
  mode: EventEnvelopeVersionMode;
  requiredFields: readonly ["schemaVersion", "aggregateVersion"];
  contracts: readonly EventContractDescriptor[];
}

const DEFAULT_SUNSET_AT = "2027-06-30T00:00:00.000Z";
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function contractEntry(
  topic: string,
  producer: string,
  aggregateType: string,
  options?: {
    legacyVersionSemantics?: LegacyVersionSemantics;
    currentSchemaVersion?: number;
    supportedSchemaVersions?: readonly number[];
    aggregateVersionRequired?: boolean;
  },
): EventContractDescriptor {
  const currentSchemaVersion = options?.currentSchemaVersion ?? 1;
  return Object.freeze({
    topic,
    producer,
    aggregateType,
    legacyVersionSemantics: options?.legacyVersionSemantics ?? "schema_version",
    currentSchemaVersion,
    supportedSchemaVersions: Object.freeze([...(options?.supportedSchemaVersions ?? [currentSchemaVersion])]),
    aggregateVersionRequired: options?.aggregateVersionRequired ?? false,
    deprecationStage: "overlap" as const,
    externalConsumerAdmission: "requires_explicit_versions" as const,
  });
}

const REGISTERED_CONTRACTS: readonly EventContractDescriptor[] = Object.freeze([
  contractEntry("catalog.product.changed", "catalog.broker_publisher", "CatalogProduct", {
    legacyVersionSemantics: "aggregate_version",
    currentSchemaVersion: 1,
    supportedSchemaVersions: [1],
    aggregateVersionRequired: true,
  }),
  contractEntry("news.raw.ingested", "pipeline.ingestion", "RawItem"),
  contractEntry("ingestion.completed", "pipeline.ingestion", "PipelineRun"),
  contractEntry("dedup.run.requested", "content.application", "DedupRun"),
  contractEntry("dedup.candidates.loaded", "dedup_engine.event_bus", "DedupRun"),
  contractEntry("dedup.clustering.completed", "dedup_engine.event_bus", "DedupRun"),
  contractEntry("dedup.persistence.completed", "dedup_engine.event_bus", "DedupRun"),
  contractEntry("dedup.run.completed", "dedup_engine.event_bus", "DedupRun"),
  contractEntry("dedup.run.failed", "dedup_engine.event_bus", "DedupRun"),
  contractEntry("pricing.scrape.requested", "cpo_pricing_engine.event_bus", "CpoPricingRun"),
  contractEntry("pricing.scrape.completed", "cpo_pricing_engine.event_bus", "CpoPricingRun"),
  contractEntry("pricing.scrape.failed", "cpo_pricing_engine.event_bus", "CpoPricingRun"),
  contractEntry("pricing.aggregation.completed", "cpo_pricing_engine.event_bus", "CpoPricingRun"),
  contractEntry("pricing.notification.created", "cpo_pricing_engine.event_bus", "CpoNotification"),
  contractEntry("pipeline.operation.requested.v1", "pipeline-operations", "PipelineOperationCommand"),
  contractEntry(
    "scraper.improvement.implementation.requested.v1",
    "scraper-improvement",
    "ScraperImprovementProposal",
  ),
  contractEntry("den.shorts.dispatched.v1", "daily-ev-news-agent/shorts-publishing", "ShortsDispatch"),
  contractEntry(
    "engagement.metrics.ingested.v1",
    "daily-ev-news-agent/engagement-analytics",
    "EngagementIngestionWindow",
  ),
  contractEntry("experiment.assigned.v1", "daily-ev-news-agent/self-optimisation", "OptimisationExperiment"),
  contractEntry("experiment.concluded.v1", "daily-ev-news-agent/self-optimisation", "OptimisationExperiment"),
  contractEntry("scheduler.command.dispatched", "scheduler", "SchedulerJob"),
  contractEntry("scheduler.job.completed", "scheduler", "SchedulerJob"),
  contractEntry("scheduler.job.skipped", "scheduler", "SchedulerJob"),
  contractEntry("scheduler.job.failed", "scheduler", "SchedulerJob"),
]);

export const EVENT_CONTRACT_REGISTRY: Readonly<Record<string, EventContractDescriptor>> = Object.freeze(
  Object.fromEntries(REGISTERED_CONTRACTS.map((entry) => [entry.topic, entry])),
);

export function getEventContract(topicRaw: string): EventContractDescriptor | null {
  const topic = normalizeText(topicRaw);
  if (!topic || !Object.prototype.hasOwnProperty.call(EVENT_CONTRACT_REGISTRY, topic)) {
    return null;
  }
  return EVENT_CONTRACT_REGISTRY[topic];
}

export function listEventContracts(): readonly EventContractDescriptor[] {
  return REGISTERED_CONTRACTS;
}

export function resolveEnvelopeOverlapStatus(options?: {
  mode?: EventEnvelopeVersionMode;
  sunsetAt?: string;
  now?: Date;
}): EventEnvelopeOverlapStatus {
  const mode: EventEnvelopeVersionMode = options?.mode === "strict" ? "strict" : "overlap";
  const sunsetRaw = normalizeText(options?.sunsetAt) || DEFAULT_SUNSET_AT;
  const parsedSunset = Date.parse(sunsetRaw);
  const sunsetAt = Number.isNaN(parsedSunset) ? DEFAULT_SUNSET_AT : new Date(parsedSunset).toISOString();
  const nowMs = (options?.now ?? new Date()).getTime();
  const sunsetExceeded = mode === "overlap" && nowMs > Date.parse(sunsetAt);
  return {
    mode,
    sunsetAt,
    legacyAliasEmitted: mode === "overlap",
    legacyAccepted: mode === "overlap",
    sunsetExceeded,
  };
}

function normalizeText(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function hasForbiddenKeys(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object" || depth > 8) return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenKeys(item, depth + 1));
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) return true;
    if (hasForbiddenKeys((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

function parseStrictPositiveInt(
  raw: unknown,
  code: EventEnvelopeContractErrorCode,
  field: string,
): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new EventEnvelopeContractError(
      code,
      `${field} must be a positive integer >= 1.`,
      { field, received: raw },
    );
  }
  return raw;
}

function parseIsoTimestamp(raw: unknown): string {
  const value = normalizeText(raw);
  if (!value) {
    throw new EventEnvelopeContractError(
      "INVALID_ENVELOPE_METADATA",
      "occurredAt is required and must be a valid ISO-8601 timestamp.",
    );
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new EventEnvelopeContractError(
      "INVALID_ENVELOPE_METADATA",
      `occurredAt "${value}" is not a valid ISO-8601 timestamp.`,
      { occurredAt: value },
    );
  }
  return new Date(parsed).toISOString();
}

function parseOffset(raw: unknown): number {
  if (raw === undefined || raw === null) return 1;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new EventEnvelopeContractError(
      "INVALID_ENVELOPE_METADATA",
      "offset must be a positive number >= 1 when supplied.",
      { offset: raw },
    );
  }
  return Math.floor(parsed);
}

export function computeOverlapLegacyVersion(
  contract: EventContractDescriptor | null,
  schemaVersion: number,
  aggregateVersion: number | null,
): number {
  if (contract?.legacyVersionSemantics === "aggregate_version" && aggregateVersion !== null) {
    return aggregateVersion;
  }
  return schemaVersion;
}

export function translateLegacyEventEnvelope<
  TPayload = unknown,
  TTopic extends string = string,
>(
  raw: unknown,
  options?: TranslateEventEnvelopeOptions,
): TranslatedEventEnvelopeResult<TPayload, TTopic> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new EventEnvelopeContractError(
      "INVALID_ENVELOPE_METADATA",
      "Event envelope must be a non-null JSON object.",
    );
  }
  if (hasForbiddenKeys(raw)) {
    throw new EventEnvelopeContractError(
      "INVALID_ENVELOPE_METADATA",
      "Event envelope contains forbidden prototype-pollution keys.",
    );
  }

  const record = raw as Record<string, unknown>;
  const mode: EventEnvelopeVersionMode = options?.mode === "strict" ? "strict" : "overlap";
  const topic = normalizeText(record.topic);
  if (!topic) {
    throw new EventEnvelopeContractError(
      "INVALID_ENVELOPE_METADATA",
      "topic is required on canonical event envelopes.",
    );
  }

  const eventId = normalizeText(record.eventId || record.id);
  if (!eventId) {
    throw new EventEnvelopeContractError(
      "INVALID_ENVELOPE_METADATA",
      "eventId is required on canonical event envelopes.",
      { topic },
    );
  }

  if (!Object.prototype.hasOwnProperty.call(record, "payload") || record.payload === undefined) {
    throw new EventEnvelopeContractError(
      "INVALID_ENVELOPE_METADATA",
      "payload is required on canonical event envelopes.",
      { topic, eventId },
    );
  }

  const occurredAt = parseIsoTimestamp(record.occurredAt);
  const publishedAtRaw = normalizeText(record.publishedAt);
  const publishedAt = publishedAtRaw ? parseIsoTimestamp(publishedAtRaw) : occurredAt;
  const key = normalizeText(record.key) || "default";
  const aggregateId = normalizeText(record.aggregateId) || key;
  const correlationId = normalizeText(record.correlationId) || aggregateId;
  const idempotencyKey = normalizeText(record.idempotencyKey) || eventId;
  const offset = parseOffset(record.offset);

  const contract = options?.contractOverride ?? getEventContract(topic);
  if (!contract) {
    throw new EventEnvelopeContractError(
      "UNKNOWN_EVENT_TOPIC",
      `Topic "${topic}" is not registered in the ADR-0001 event contract registry; refusing to guess version semantics.`,
      { topic, eventId },
    );
  }

  const hasExplicitSchemaVersion = record.schemaVersion !== undefined;
  const hasExplicitAggregateVersion = record.aggregateVersion !== undefined;
  const hasLegacyVersion = record.version !== undefined && record.version !== null;

  let schemaVersion: number;
  let aggregateVersion: number | null;
  let translatedFromLegacy = false;
  let legacySemanticsApplied: LegacyVersionSemantics | null = null;
  let deprecationWarning: string | null = null;

  if (hasExplicitSchemaVersion) {
    if (mode === "strict" && hasLegacyVersion) {
      throw new EventEnvelopeContractError(
        "LEGACY_VERSION_DEPRECATED",
        `Deprecated legacy field "version" is forbidden in strict mode for topic "${topic}".`,
        { topic, eventId },
      );
    }

    schemaVersion = parseStrictPositiveInt(record.schemaVersion, "INVALID_SCHEMA_VERSION", "schemaVersion");
    if (!contract.supportedSchemaVersions.includes(schemaVersion)) {
      throw new EventEnvelopeContractError(
        "INVALID_SCHEMA_VERSION",
        `Unsupported schemaVersion ${schemaVersion} for topic "${topic}". Supported: [${contract.supportedSchemaVersions.join(", ")}].`,
        { topic, schemaVersion, supportedSchemaVersions: contract.supportedSchemaVersions },
      );
    }

    if (record.aggregateVersion === null || record.aggregateVersion === undefined) {
      if (contract.aggregateVersionRequired) {
        throw new EventEnvelopeContractError(
          "INVALID_AGGREGATE_VERSION",
          `Topic "${topic}" requires an explicit positive integer aggregateVersion.`,
          { topic, eventId },
        );
      }
      aggregateVersion = null;
    } else {
      aggregateVersion = parseStrictPositiveInt(
        record.aggregateVersion,
        "INVALID_AGGREGATE_VERSION",
        "aggregateVersion",
      );
    }

    if (hasLegacyVersion) {
      const legacyVersion = parseStrictPositiveInt(record.version, "AMBIGUOUS_LEGACY_VERSION", "version");
      const expectedLegacyVersion = computeOverlapLegacyVersion(contract, schemaVersion, aggregateVersion);
      if (legacyVersion !== expectedLegacyVersion) {
        throw new EventEnvelopeContractError(
          "AMBIGUOUS_LEGACY_VERSION",
          `Conflicting legacy version ${legacyVersion} for topic "${topic}" (expected ${expectedLegacyVersion} under ${contract.legacyVersionSemantics} semantics).`,
          {
            topic,
            eventId,
            legacyVersion,
            expectedLegacyVersion,
            schemaVersion,
            aggregateVersion,
            legacyVersionSemantics: contract.legacyVersionSemantics,
          },
        );
      }
      deprecationWarning = `Deprecated legacy field "version" present on "${topic}" during overlap window.`;
    }
  } else {
    if (mode === "strict") {
      throw new EventEnvelopeContractError(
        "LEGACY_VERSION_DEPRECATED",
        `Legacy envelope without explicit schemaVersion is rejected in strict mode for topic "${topic}".`,
        { topic, eventId },
      );
    }
    if (!hasLegacyVersion) {
      throw new EventEnvelopeContractError(
        "INVALID_SCHEMA_VERSION",
        `Envelope for topic "${topic}" must declare schemaVersion (or legacy version during overlap).`,
        { topic, eventId },
      );
    }

    const legacyVersion = parseStrictPositiveInt(
      record.version,
      contract.legacyVersionSemantics === "aggregate_version"
        ? "INVALID_AGGREGATE_VERSION"
        : "INVALID_SCHEMA_VERSION",
      "version",
    );

    if (contract.legacyVersionSemantics === "aggregate_version") {
      schemaVersion = contract.currentSchemaVersion;
      if (hasExplicitAggregateVersion && record.aggregateVersion !== null) {
        const explicitAgg = parseStrictPositiveInt(
          record.aggregateVersion,
          "INVALID_AGGREGATE_VERSION",
          "aggregateVersion",
        );
        if (explicitAgg !== legacyVersion) {
          throw new EventEnvelopeContractError(
            "AMBIGUOUS_LEGACY_VERSION",
            `Conflicting aggregateVersion ${explicitAgg} and legacy version ${legacyVersion} for topic "${topic}".`,
            { topic, eventId, explicitAgg, legacyVersion },
          );
        }
        aggregateVersion = explicitAgg;
      } else {
        aggregateVersion = legacyVersion;
      }
    } else {
      schemaVersion = legacyVersion;
      if (!contract.supportedSchemaVersions.includes(schemaVersion)) {
        throw new EventEnvelopeContractError(
          "INVALID_SCHEMA_VERSION",
          `Legacy version ${legacyVersion} translates to unsupported schemaVersion for topic "${topic}".`,
          { topic, schemaVersion, supportedSchemaVersions: contract.supportedSchemaVersions },
        );
      }
      if (hasExplicitAggregateVersion && record.aggregateVersion !== null) {
        aggregateVersion = parseStrictPositiveInt(
          record.aggregateVersion,
          "INVALID_AGGREGATE_VERSION",
          "aggregateVersion",
        );
      } else {
        aggregateVersion = null;
      }
    }

    translatedFromLegacy = true;
    legacySemanticsApplied = contract.legacyVersionSemantics;
    deprecationWarning = `Translated legacy ADR-0001 v1 envelope for "${topic}" using ${contract.legacyVersionSemantics} semantics.`;
  }

  const overlapVersion = computeOverlapLegacyVersion(contract, schemaVersion, aggregateVersion);
  const envelope: CanonicalEventEnvelope<TPayload, TTopic> = {
    eventId,
    idempotencyKey,
    topic: topic as TTopic,
    key,
    aggregateId,
    correlationId,
    schemaVersion,
    aggregateVersion,
    version: overlapVersion,
    payload: record.payload as TPayload,
    offset,
    occurredAt,
    id: eventId,
    publishedAt,
  };

  return {
    envelope,
    translatedFromLegacy,
    legacySemanticsApplied,
    contract,
    deprecationWarning,
  };
}

export function assertExternalConsumerAdmission(
  input: ExternalConsumerAdmissionRequest,
): ExternalConsumerAdmissionReceipt {
  const consumerId = normalizeText(input?.consumerId);
  if (!consumerId) {
    throw new EventEnvelopeContractError(
      "EXTERNAL_CONSUMER_ADMISSION_DENIED",
      "External consumer admission requires a non-empty consumerId.",
    );
  }
  if (!input?.supportsExplicitVersions) {
    throw new EventEnvelopeContractError(
      "EXTERNAL_CONSUMER_ADMISSION_DENIED",
      `External consumer "${consumerId}" cannot be admitted without explicit schemaVersion and aggregateVersion support.`,
      { consumerId },
    );
  }
  const topics = Array.isArray(input.topics) ? input.topics.map((item) => normalizeText(item)).filter(Boolean) : [];
  if (topics.length === 0) {
    throw new EventEnvelopeContractError(
      "EXTERNAL_CONSUMER_ADMISSION_DENIED",
      `External consumer "${consumerId}" must declare at least one subscribed topic.`,
      { consumerId },
    );
  }

  const contracts: EventContractDescriptor[] = [];
  for (const topic of [...new Set(topics)]) {
    const contract = getEventContract(topic);
    if (!contract) {
      throw new EventEnvelopeContractError(
        "EXTERNAL_CONSUMER_ADMISSION_DENIED",
        `External consumer "${consumerId}" cannot subscribe to unregistered topic "${topic}".`,
        { consumerId, topic },
      );
    }
    contracts.push(contract);
  }

  const mode: EventEnvelopeVersionMode = input.mode === "overlap" ? "overlap" : "strict";
  return {
    admitted: true,
    consumerId,
    mode,
    requiredFields: ["schemaVersion", "aggregateVersion"],
    contracts,
  };
}
