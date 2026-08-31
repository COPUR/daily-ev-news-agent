import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const compose = fs.readFileSync(path.resolve(process.cwd(), "..", "docker-compose.yml"), "utf-8");

describe("local Compose event delivery", () => {
  it("starts a durable Kafka-compatible broker and waits for topic bootstrap", () => {
    expect(compose).toContain("redpanda:v24.3.7");
    expect(compose).toMatch(/redpanda-data:\/var\/lib\/redpanda\/data/);
    expect(compose).toMatch(/redpanda-init:[\s\S]*condition: service_healthy/);
    expect(compose).toMatch(/app:[\s\S]*redpanda-init:[\s\S]*condition: service_completed_successfully/);
    expect(compose).toContain('rpk topic create "$$topic"');
  });

  it("routes the local outbox through Redpanda without changing MongoDB authority", () => {
    expect(compose).toMatch(/EVENT_OUTBOX_DISPATCHER_ENABLED: "true"/);
    expect(compose).toMatch(/EVENT_BROKER_KAFKA_TOPICS_CSV: "\*"/);
    expect(compose).toMatch(/KAFKA_BROKERS_CSV: redpanda:9092/);
    expect(compose).toMatch(/MONGODB_URI: mongodb:\/\/mongodb:27017\/daily_ev_news_agent\?replicaSet=rs0&directConnection=true/);
  });

  it.each([
    "news.raw.ingested",
    "ingestion.completed",
    "dedup.run.requested",
    "dedup.candidates.loaded",
    "dedup.clustering.completed",
    "dedup.persistence.completed",
    "dedup.run.completed",
    "dedup.run.failed",
    "pricing.scrape.requested",
    "pricing.scrape.completed",
    "pricing.scrape.failed",
    "pricing.aggregation.completed",
    "pricing.notification.created",
    "scraper.improvement.implementation.requested.v1",
    "pipeline.operation.requested.v1",
  ])("bootstraps the %s topic", (topic) => {
    expect(compose).toContain(topic);
  });
});
