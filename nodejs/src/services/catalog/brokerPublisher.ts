import { createCanonicalEventEnvelope } from "../eventing/envelope.js";
import {
  getEventBrokerPublisherForTopic,
  type EventBrokerPublisher,
  type EventBrokerRoutingDecision,
} from "../eventing/broker.js";
import type { CatalogEventPublisherPort } from "./ports.js";
import type { CatalogBrokerOutboxEvent } from "./types.js";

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
    const { publisher, decision } = this.resolveBroker(event.eventType);
    await publisher.connect();
    const envelope = createCanonicalEventEnvelope({
      eventId: event.id,
      idempotencyKey: `catalog:${event.id}`,
      topic: event.eventType,
      key: event.aggregateId,
      aggregateId: event.aggregateId,
      correlationId: event.id,
      version: event.aggregateVersion,
      offset: event.aggregateVersion,
      occurredAt: event.occurredAt,
      payload: event.payload,
    });
    await publisher.publish({
      topic: envelope.topic,
      key: envelope.key,
      payload: envelope,
      headers: {
        eventId: envelope.eventId,
        idempotencyKey: envelope.idempotencyKey,
        aggregateId: envelope.aggregateId,
        aggregateVersion: String(envelope.version),
        correlationId: envelope.correlationId,
        occurredAt: envelope.occurredAt,
        routingProvider: decision.selectedProvider,
      },
    });
  }

  async close(): Promise<void> {
    // See class comment: shared publishers close in stopEventOutboxDispatcher.
  }
}
