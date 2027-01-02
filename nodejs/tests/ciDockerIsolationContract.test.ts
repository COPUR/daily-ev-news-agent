import { spawnSync } from "node:child_process";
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
      expect(startMongo?.run).toContain("AlreadyInitialized");
      expect(startMongo?.run).toContain("primary_ready");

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

  it("removes anonymous Docker volumes (-v) on all container cleanups, scopes always() cleanup to the run, and fails CI on volume growth", () => {
    const ciRaw = fs.readFileSync(ciWorkflowPath, "utf8");
    const doc = parseDocument(ciRaw).toJS() as {
      jobs?: Record<
        string,
        {
          steps?: Array<{ name?: string; if?: string; run?: string; env?: Record<string, string> }>;
        }
      >;
    };

    const bareCiRm = ciRaw.match(/^\s*[^\n#]*\bdocker\s+rm\b(?![^\n]*(?:-v\b|--volumes\b))[^\n]*/gm) ?? [];
    expect(bareCiRm, `ci.yml has docker rm without -v/--volumes: ${bareCiRm.join("\n")}`).toEqual([]);

    const eventingScript = fs.readFileSync(eventingLocalPath, "utf8");
    const eventingDockerRmCalls = eventingScript.match(/run\("docker",\s*\[[^\]]*"rm"[^\]]*\]\)/g) ?? [];
    expect(eventingDockerRmCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of eventingDockerRmCalls) {
      expect(call).toContain('"-v"');
    }

    const haDrillScript = fs.readFileSync(path.join(repoRoot, "scripts", "drill-mongo-ha.sh"), "utf8");
    const bareDrillRm =
      haDrillScript.match(/^\s*[^\n#]*\bdocker\s+rm\b(?![^\n]*(?:-v\b|--volumes\b))[^\n]*/gm) ?? [];
    expect(bareDrillRm, `drill-mongo-ha.sh has docker rm without -v: ${bareDrillRm.join("\n")}`).toEqual([]);

    const releaseRaw = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "release-images.yml"), "utf8");
    const bareReleaseRm =
      releaseRaw.match(/^\s*[^\n#]*\bdocker\s+rm\b(?![^\n]*(?:-v\b|--volumes\b))[^\n]*/gm) ?? [];
    expect(bareReleaseRm, `release-images.yml has docker rm without -v/--volumes: ${bareReleaseRm.join("\n")}`).toEqual(
      [],
    );

    const qualitySteps = doc.jobs?.quality?.steps ?? [];
    const qualityStopKafka = qualitySteps.find((s) => s.name === "Stop cumulative BDD Kafka");
    const qualityStopMongo = qualitySteps.find((s) => s.name === "Stop MongoDB replica set");
    expect(qualityStopKafka?.if).toBe("always()");
    expect(qualityStopKafka?.run).toContain("-v");
    expect(qualityStopKafka?.run).toContain("github.run_id");
    expect(qualityStopKafka?.run).not.toMatch(/\bdaily-ev-kafka\b(?!-bdd)/);
    expect(qualityStopMongo?.if).toBe("always()");
    expect(qualityStopMongo?.run).toContain("-v");
    expect(qualityStopMongo?.run).toContain("github.run_id");
    expect(qualityStopMongo?.run).not.toMatch(/\bmongodb-ci\b(?!-)/);

    const eventingSteps = doc.jobs?.["eventing-smoke"]?.steps ?? [];
    const eventingStopKafka = eventingSteps.find((s) => s.name === "Stop local Kafka");
    const eventingStopMongo = eventingSteps.find((s) => s.name === "Stop MongoDB replica set");
    expect(eventingStopKafka?.if).toBe("always()");
    expect(eventingStopKafka?.run).toContain("-v");
    expect(eventingStopKafka?.run).toContain("EVENTING_KAFKA_CONTAINER=");
    expect(eventingStopKafka?.run).toContain("github.run_id");
    expect(eventingStopKafka?.run).not.toMatch(/\bdaily-ev-kafka\b(?!-)/);
    expect(eventingStopMongo?.if).toBe("always()");
    expect(eventingStopMongo?.run).toContain("-v");
    expect(eventingStopMongo?.run).toContain("github.run_id");
    expect(eventingStopMongo?.run).not.toMatch(/\bmongodb-eventing-ci\b(?!-)/);

    const haSteps = doc.jobs?.["mongo-ha-drill"]?.steps ?? [];
    const haStop = haSteps.find((s) => s.name === "Stop MongoDB HA stack");
    expect(haStop?.if).toBe("always()");
    expect(haStop?.run).toContain("down -v");
    expect(haStop?.run).toContain("-v");
    expect(haStop?.run).toContain("github.run_id");

    const composeSteps = doc.jobs?.["compose-smoke"]?.steps ?? [];
    const composeStop = composeSteps.find((s) => s.name === "Stop stack");
    expect(composeStop?.if).toBe("always()");
    expect(composeStop?.run).toContain("down -v");
    expect(composeStop?.run).toContain("github.run_id");

    for (const jobName of [
      "quality",
      "keycloak-dpop-contract",
      "eventing-smoke",
      "mongo-ha-drill",
      "compose-smoke",
    ] as const) {
      const steps = doc.jobs?.[jobName]?.steps ?? [];
      const snap = steps.find((s) => s.name === "Snapshot anonymous Docker volumes");
      const verify = steps.find((s) => s.name === "Verify zero leaked anonymous Docker volumes");
      expect(snap?.run, `${jobName} missing Snapshot anonymous Docker volumes`).toContain(
        "ci-docker-volume-guard.mjs snapshot",
      );
      expect(verify?.if, `${jobName} Verify volume step must run always()`).toBe("always()");
      expect(verify?.run, `${jobName} missing Verify zero leaked anonymous Docker volumes`).toContain(
        "ci-docker-volume-guard.mjs verify",
      );
    }
  });

  it("enforces repository branch naming policy on active feature/bugfix branches", () => {
    const branchResult = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    const activeBranch =
      process.env.GITHUB_HEAD_REF?.trim()
      || (branchResult.status === 0 ? branchResult.stdout.trim() : "");
    if (!activeBranch || activeBranch === "HEAD") {
      return;
    }
    const check = spawnSync("node", [path.join(repoRoot, "scripts", "check_branch_naming.mjs")], {
      cwd: repoRoot,
      env: { ...process.env, GITHUB_HEAD_REF: activeBranch },
      encoding: "utf8",
    });
    expect(check.status, check.stderr || check.stdout).toBe(0);
  });
});
