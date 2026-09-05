import { afterEach, describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import {
  closeAllEventBrokerPublishers,
  getEventBrokerPublisherForTopic,
  getRequiredEventBrokerProviders,
} from "../src/services/eventing/broker.js";

const baseline = {
  EVENT_BROKER_PROVIDER: env.EVENT_BROKER_PROVIDER,
  EVENT_BROKER_ROUTING_MODE: env.EVENT_BROKER_ROUTING_MODE,
  EVENT_BROKER_GUARDRAIL_MODE: env.EVENT_BROKER_GUARDRAIL_MODE,
  EVENT_BROKER_RABBITMQ_TOPICS: [...env.EVENT_BROKER_RABBITMQ_TOPICS],
  EVENT_BROKER_KAFKA_TOPICS: [...env.EVENT_BROKER_KAFKA_TOPICS],
  EVENT_GUARDRAIL_MONGODB_ONLY: env.EVENT_GUARDRAIL_MONGODB_ONLY,
};

afterEach(async () => {
  env.EVENT_BROKER_PROVIDER = baseline.EVENT_BROKER_PROVIDER;
  env.EVENT_BROKER_ROUTING_MODE = baseline.EVENT_BROKER_ROUTING_MODE;
  env.EVENT_BROKER_GUARDRAIL_MODE = baseline.EVENT_BROKER_GUARDRAIL_MODE;
  env.EVENT_BROKER_RABBITMQ_TOPICS = [...baseline.EVENT_BROKER_RABBITMQ_TOPICS];
  env.EVENT_BROKER_KAFKA_TOPICS = [...baseline.EVENT_BROKER_KAFKA_TOPICS];
  env.EVENT_GUARDRAIL_MONGODB_ONLY = baseline.EVENT_GUARDRAIL_MONGODB_ONLY;
  await closeAllEventBrokerPublishers();
});

describe("event broker routing policy", () => {
  it("routes task-like topics to RabbitMQ in policy mode", () => {
    env.EVENT_GUARDRAIL_MONGODB_ONLY = true;
    env.EVENT_BROKER_PROVIDER = "kafka";
    env.EVENT_BROKER_ROUTING_MODE = "policy";
    env.EVENT_BROKER_GUARDRAIL_MODE = "warn";
    env.EVENT_BROKER_RABBITMQ_TOPICS = [];
    env.EVENT_BROKER_KAFKA_TOPICS = [];

    const resolved = getEventBrokerPublisherForTopic("pricing.scrape.requested");
    expect(resolved.publisher.provider).toBe("rabbitmq");
    expect(resolved.decision.selectedProvider).toBe("rabbitmq");
    expect(resolved.decision.recommendedProvider).toBe("rabbitmq");
  });

  it("routes stream-like topics to Kafka in policy mode", () => {
    env.EVENT_GUARDRAIL_MONGODB_ONLY = true;
    env.EVENT_BROKER_PROVIDER = "rabbitmq";
    env.EVENT_BROKER_ROUTING_MODE = "policy";
    env.EVENT_BROKER_GUARDRAIL_MODE = "warn";
    env.EVENT_BROKER_RABBITMQ_TOPICS = [];
    env.EVENT_BROKER_KAFKA_TOPICS = [];

    const resolved = getEventBrokerPublisherForTopic("pricing.snapshot.changed");
    expect(resolved.publisher.provider).toBe("kafka");
    expect(resolved.decision.selectedProvider).toBe("kafka");
    expect(resolved.decision.recommendedProvider).toBe("kafka");
  });

  it("enforces strict mode when fixed routing violates guardrail recommendation", () => {
    env.EVENT_GUARDRAIL_MONGODB_ONLY = true;
    env.EVENT_BROKER_PROVIDER = "kafka";
    env.EVENT_BROKER_ROUTING_MODE = "fixed";
    env.EVENT_BROKER_GUARDRAIL_MODE = "strict";
    env.EVENT_BROKER_RABBITMQ_TOPICS = [];
    env.EVENT_BROKER_KAFKA_TOPICS = [];

    expect(() => getEventBrokerPublisherForTopic("pricing.scrape.requested")).toThrow(
      /Broker guardrail violation/i,
    );
  });

  it("applies explicit override lists before heuristic policy", () => {
    env.EVENT_GUARDRAIL_MONGODB_ONLY = true;
    env.EVENT_BROKER_PROVIDER = "rabbitmq";
    env.EVENT_BROKER_ROUTING_MODE = "policy";
    env.EVENT_BROKER_GUARDRAIL_MODE = "warn";
    env.EVENT_BROKER_RABBITMQ_TOPICS = [];
    env.EVENT_BROKER_KAFKA_TOPICS = ["pricing.scrape.requested"];

    const resolved = getEventBrokerPublisherForTopic("pricing.scrape.requested");
    expect(resolved.publisher.provider).toBe("kafka");
    expect(resolved.decision.reason).toContain("EVENT_BROKER_KAFKA_TOPICS");
  });

  it("supports wildcard override patterns for kafka-only deployments", () => {
    env.EVENT_GUARDRAIL_MONGODB_ONLY = true;
    env.EVENT_BROKER_PROVIDER = "kafka";
    env.EVENT_BROKER_ROUTING_MODE = "policy";
    env.EVENT_BROKER_GUARDRAIL_MODE = "strict";
    env.EVENT_BROKER_RABBITMQ_TOPICS = [];
    env.EVENT_BROKER_KAFKA_TOPICS = ["*.requested", "*.notification.*"];

    const requested = getEventBrokerPublisherForTopic("scheduler.job.run.requested");
    expect(requested.publisher.provider).toBe("kafka");
    expect(requested.decision.reason).toContain("*.requested");

    const notification = getEventBrokerPublisherForTopic("pricing.notification.created");
    expect(notification.publisher.provider).toBe("kafka");
    expect(notification.decision.reason).toContain("*.notification.*");
  });

  it("requires every provider that policy routing can select", () => {
    env.EVENT_BROKER_PROVIDER = "kafka";
    env.EVENT_BROKER_ROUTING_MODE = "policy";
    env.EVENT_BROKER_RABBITMQ_TOPICS = [];
    env.EVENT_BROKER_KAFKA_TOPICS = [];

    expect(getRequiredEventBrokerProviders()).toEqual(["kafka", "rabbitmq"]);

    env.EVENT_BROKER_KAFKA_TOPICS = ["*"];
    expect(getRequiredEventBrokerProviders()).toEqual(["kafka"]);

    env.EVENT_BROKER_RABBITMQ_TOPICS = ["pricing.*"];
    expect(getRequiredEventBrokerProviders()).toEqual(["rabbitmq", "kafka"]);

    env.EVENT_BROKER_RABBITMQ_TOPICS = ["*"];
    expect(getRequiredEventBrokerProviders()).toEqual(["rabbitmq"]);
  });

  it("requires only the fixed provider when policy routing is disabled", () => {
    env.EVENT_BROKER_ROUTING_MODE = "fixed";
    env.EVENT_BROKER_PROVIDER = "rabbitmq";

    expect(getRequiredEventBrokerProviders()).toEqual(["rabbitmq"]);
  });
});
