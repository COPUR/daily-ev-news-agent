import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const ciWorkflowPath = path.join(repoRoot, ".github", "workflows", "ci.yml");
const eventingLocalPath = path.join(repoRoot, "nodejs", "scripts", "eventing-local.mjs");

describe("CI Docker isolation and dynamic port contract", () => {
  it("avoids fixed host port 27017 bindings and enforces pre-start plus always() cleanup in ci.yml", () => {
    const raw = fs.readFileSync(ciWorkflowPath, "utf8");
    const doc = parseDocument(raw).toJS() as {
      jobs?: Record<string, { steps?: Array<{ name?: string; if?: string; run?: string }> }>;
    };

    expect(raw).not.toMatch(/--publish\s+(?:127\.0\.0\.1:)?27017:27017/);
    expect(raw).not.toMatch(/-p\s+(?:127\.0\.0\.1:)?27017:27017/);

    for (const jobName of ["quality", "eventing-smoke"]) {
      const steps = doc.jobs?.[jobName]?.steps ?? [];
      const startMongo = steps.find((step) => step.name === "Start MongoDB replica set");
      const stopMongo = steps.find((step) => step.name === "Stop MongoDB replica set");

      expect(startMongo?.run, `${jobName} missing Start MongoDB replica set`).toBeTruthy();
      expect(startMongo?.run).toContain("github.run_id");
      expect(startMongo?.run).toContain("docker rm -f");
      expect(startMongo?.run).toContain("127.0.0.1::27017");
      expect(startMongo?.run).toContain("GITHUB_ENV");

      expect(stopMongo?.if).toBe("always()");
      expect(stopMongo?.run).toContain("docker rm -f");
    }

    const eventingSteps = doc.jobs?.["eventing-smoke"]?.steps ?? [];
    const startKafka = eventingSteps.find((step) => step.name === "Start local Kafka");
    const stopKafka = eventingSteps.find((step) => step.name === "Stop local Kafka");

    expect(startKafka?.run).toContain("EVENTING_KAFKA_CONTAINER");
    expect(startKafka?.run).toContain("github.run_id");
    expect(startKafka?.run).toContain("EVENTING_KAFKA_PORT");
    expect(startKafka?.run).toContain("docker rm -f");
    expect(stopKafka?.if).toBe("always()");
    expect(stopKafka?.run).toContain("docker rm -f");
  });

  it("advertises dynamic EVENTING_KAFKA_PORT in eventing-local.mjs", () => {
    const script = fs.readFileSync(eventingLocalPath, "utf8");
    expect(script).toContain("PLAINTEXT://127.0.0.1:${KAFKA_PORT}");
    expect(script).not.toContain('"PLAINTEXT://127.0.0.1:9092"');
  });
});
