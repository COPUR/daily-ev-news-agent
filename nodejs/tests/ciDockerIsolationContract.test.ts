import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const ciWorkflowPath = path.join(repoRoot, ".github", "workflows", "ci.yml");
const eventingLocalPath = path.join(repoRoot, "nodejs", "scripts", "eventing-local.mjs");

describe("CI Docker isolation and dynamic port contract", () => {
  it("avoids fixed host port 27017 bindings, binds matching mongod --port, and enforces pre-start plus always() cleanup in ci.yml", () => {
    const raw = fs.readFileSync(ciWorkflowPath, "utf8");
    const doc = parseDocument(raw).toJS() as {
      jobs?: Record<string, { steps?: Array<{ name?: string; if?: string; run?: string; env?: Record<string, string> }> }>;
    };

    expect(raw).not.toMatch(/--publish\s+(?:127\.0\.0\.1:)?27017:27017/);
    expect(raw).not.toMatch(/-p\s+(?:127\.0\.0\.1:)?27017:27017/);

    for (const [jobName, portVar] of [
      ["quality", "MONGO_CI_PORT"],
      ["eventing-smoke", "MONGO_EVENTING_PORT"],
    ] as const) {
      const steps = doc.jobs?.[jobName]?.steps ?? [];
      const startMongo = steps.find((step) => step.name === "Start MongoDB replica set");
      const stopMongo = steps.find((step) => step.name === "Stop MongoDB replica set");

      expect(startMongo?.run, `${jobName} missing Start MongoDB replica set`).toBeTruthy();
      expect(startMongo?.run).toContain("github.run_id");
      expect(startMongo?.run).toContain("docker rm -f");
      expect(startMongo?.run).toContain(`--publish "127.0.0.1:\${${portVar}}:\${${portVar}}"`);
      expect(startMongo?.run).toContain(`--port "\${${portVar}}"`);
      expect(startMongo?.run).toContain(`mongosh --port "\${${portVar}}"`);
      expect(startMongo?.run).toContain("GITHUB_ENV");

      expect(stopMongo?.if).toBe("always()");
      expect(stopMongo?.run).toContain("docker rm -f");
    }

    const dpopSteps = doc.jobs?.["keycloak-dpop-contract"]?.steps ?? [];
    const dpopIntegration = dpopSteps.find((step) => step.name === "Verify real DPoP token and project middleware");
    expect(dpopIntegration?.env?.KEYCLOAK_HOST_PORT).toBeUndefined();
    expect(dpopIntegration?.run).toContain("KEYCLOAK_HOST_PORT");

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

  it("caps TypeScript 7 (tsgo) memory in build script, Dockerfile, and CI for 3g DinD runners", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "nodejs", "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.build).toContain("tsc -p tsconfig.json");
    expect(pkg.scripts?.build).toContain("--singleThreaded");

    const dockerfile = fs.readFileSync(path.join(repoRoot, "nodejs", "Dockerfile"), "utf8");
    expect(dockerfile).toContain("ENV GOMEMLIMIT=1024MiB");
    expect(dockerfile).toMatch(/^RUN NODE_OPTIONS="--max-old-space-size=2048" npm run build$/m);

    const raw = fs.readFileSync(ciWorkflowPath, "utf8");
    const doc = parseDocument(raw).toJS() as {
      jobs?: Record<string, { steps?: Array<{ name?: string; run?: string; env?: Record<string, string> }> }>;
    };
    const qualityBuild = (doc.jobs?.quality?.steps ?? []).find((step) => step.name === "Build");
    expect(qualityBuild?.env?.GOMEMLIMIT).toBe("1024MiB");

    const haRun = (doc.jobs?.["mongo-ha-drill"]?.steps ?? []).find(
      (step) => step.name === "Run live 3-member MongoDB HA drills",
    );
    expect(haRun?.run).toContain("down -v");
    expect(haRun?.run).toContain("docker rm -f");
  });

  it("provisions and cleans up an ephemeral Kafka broker for Cumulative BDD regression", () => {
    const raw = fs.readFileSync(ciWorkflowPath, "utf8");
    const doc = parseDocument(raw).toJS() as {
      jobs?: Record<
        string,
        { steps?: Array<{ name?: string; if?: string; env?: Record<string, string>; run?: string }> }
      >;
    };
    const qualitySteps = doc.jobs?.quality?.steps ?? [];
    const uatSmokeStep = qualitySteps.find((step) => step.name === "UAT workflow smoke");
    const bddStep = qualitySteps.find((step) => step.name === "Cumulative BDD regression (@mvp or @mvp2)");
    const stopKafkaBdd = qualitySteps.find((step) => step.name === "Stop cumulative BDD Kafka");

    expect(uatSmokeStep?.run).toBeDefined();
    expect(uatSmokeStep?.run).not.toContain("BDD_KAFKA_CONTAINER");
    expect(bddStep?.env?.NEWS_SOURCE_WORKER_CRON).toBe("59 23 31 12 *");
    expect(bddStep?.run).toContain("EVENTING_KAFKA_CONTAINER");
    expect(bddStep?.run).toContain("EVENTING_KAFKA_PORT");
    expect(bddStep?.run).toContain("EVENTING_KAFKA_MEMORY");
    expect(bddStep?.run).toContain("KAFKA_BROKERS_CSV");
    expect(bddStep?.run).toContain("eventing:kafka:up");
    expect(bddStep?.run).toContain("pipeline.operation.requested.v1");
    expect(bddStep?.run).toContain("${BDD_KAFKA_CONTAINER:-}");
    expect(stopKafkaBdd?.if).toBe("always()");
    expect(stopKafkaBdd?.run).toContain("docker rm -f");
  });
});
