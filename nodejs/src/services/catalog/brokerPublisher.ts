import { env } from "../../config/env.js";
import { EventEnvelopeContractError } from "../eventing/contractRegistry.js";
import { createCanonicalEventEnvelope, serializeEnvelopeForWire } from "../eventing/envelope.js";
import {
  getEventBrokerPublisherForTopic,
  type EventBrokerPublisher,
  type EventBrokerRoutingDecision,
} from "../eventing/broker.js";
import type { CatalogEventPublisherPort } from "./ports.js";
import type { CatalogBrokerOutboxEvent } from "./types.js";

const CATALOG_EVENT_SCHEMA_VERSION = 1;

export type CatalogBrokerResolver = (topic: string) => {
  publisher: EventBrokerPublisher;
  decision: EventBrokerRoutingDecision;
};

// Uses the shared transport registry. Broker connections are closed by the
// application-wide eventing shutdown path so dispatchers cannot close each
// other's active producer or channel.
export class CatalogEventBrokerPublisher implements CatalogEventPublisherPort {
  constructor(private readonly resolveBroker: CatalogBrokerResolver = getEventBrokerPublisherForTopic) {}

  async publish(event: CatalogBrokerOutboxEvent): Promise<void> {
    if (!Number.isInteger(event.aggregateVersion) || event.aggregateVersion < 1) {
      throw new EventEnvelopeContractError(
        "INVALID_AGGREGATE_VERSION",
        `Catalog broker event "${event.id}" requires a positive integer aggregateVersion >= 1.`,
        { eventId: event.id, topic: event.eventType, aggregateVersion: event.aggregateVersion },
      );
    }
    const { publisher, decision } = this.resolveBroker(event.eventType);
    await publisher.connect();
    const envelope = createCanonicalEventEnvelope({
      eventId: event.id,
      idempotencyKey: `catalog:${event.id}`,
      topic: event.eventType,
      key: event.aggregateId,
      aggregateId: event.aggregateId,
      correlationId: event.id,
      schemaVersion: CATALOG_EVENT_SCHEMA_VERSION,
      aggregateVersion: event.aggregateVersion,
      offset: event.aggregateVersion,
      occurredAt: event.occurredAt,
      payload: event.payload,
    });
    const wire = serializeEnvelopeForWire(envelope, {
      mode: env.EVENT_ENVELOPE_VERSION_MODE,
      extraHeaders: {
        routingProvider: decision.selectedProvider,
      },
    });
    await publisher.publish({
      topic: envelope.topic,
      key: envelope.key,
      payload: wire.payload,
      headers: wire.headers,
    });
  }

  async close(): Promise<void> {
    // See class comment: shared publishers close in stopEventOutboxDispatcher.
  }
}
