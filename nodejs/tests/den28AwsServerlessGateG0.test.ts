import { describe, expect, it } from "vitest";
import {
  buildCanonicalEpdkPilotDataset,
  buildCanonicalGateG0Input,
  calculateLeanHttpDemoCost,
  evaluateCapabilityDisposition,
  evaluateComputeComparison,
  evaluateCostModel,
  evaluateEphemeralAwsReadiness,
  evaluateGateG0,
  executeReadOnlyEpdkPilot,
  GateG0ValidationError,
  validateWorkloadBaseline,
  verifyDddOwnership,
  verifyRestoreRollbackDrill,
} from "../src/services/awsServerlessGate/index.js";

describe("DEN-28 / ARCH-001: Go-native AWS Serverless Gate G0 & Read-Only Pilot", () => {
  it("reproduces the corrected 100k x 128 MB x 10 ms lean HTTP API demonstration cost ($0.12167)", () => {
    const demo = calculateLeanHttpDemoCost({
      requests: 100_000,
      memoryGb: 0.125,
      durationSeconds: 0.01,
      lambdaRequestRatePerMillionUsd: 0.2,
      lambdaArmGbSecondRateUsd: 0.0000133334,
      httpApiRatePerMillionUsd: 1.0,
    });

    expect(demo.gbSeconds).toBe(125);
    expect(demo.lambdaDurationUsd).toBeCloseTo(0.001666675, 9);
    expect(demo.lambdaRequestsUsd).toBeCloseTo(0.02, 6);
    expect(demo.lambdaSubtotalUsd).toBeCloseTo(0.02167, 5);
    expect(demo.httpApiUsd).toBeCloseTo(0.1, 6);
    expect(demo.leanHttpDemoSubtotalUsd).toBe(0.12167);
  });

  it("evaluates the canonical Gate G0 evidence baseline deterministically and retains Node/MongoDB as sole authority", () => {
    const input = buildCanonicalGateG0Input();
    const first = evaluateGateG0(input);
    const second = evaluateGateG0(input);

    expect(first).toEqual(second);
    expect(first.evidenceDigestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(first.soleAuthority).toBe("node-mongodb");
    expect(first.capabilityDisposition.coveragePct).toBe(100);
    expect(first.capabilityDisposition.omittedCapabilities).toEqual([]);
    expect(first.workloadBaseline.valid).toBe(true);
    expect(first.computeComparison.candidates).toHaveLength(4);
    expect(first.computeComparison.armVsX86SpeedupPct).toBeGreaterThanOrEqual(0);
    expect(first.costModel.scenarios).toHaveLength(5);
    expect(first.costModel.freeTierExcludedFromBaseline).toBe(true);
    expect(first.dddOwnership.dualWriterCount).toBe(0);
    expect(first.dddOwnership.firstReadPilotContext).toBe("cpo-epdk-read-projection");
    expect(first.dddOwnership.firstAuthorityCandidateContext).toBe("acquisition");
    expect(first.ephemeralAws.localContractChecksPassed).toBe(true);
    expect(first.ephemeralAws.liveAwsSandboxVerified).toBe(false);
    expect(first.restoreRollback.passed).toBe(true);
    expect(first.decision).toBe("conditional_hold_pending_aws_sandbox");
  });

  it("returns approve_pilot_repo_creation only when live AWS sandbox and OIDC checks are also verified", () => {
    const base = buildCanonicalGateG0Input();
    const withLiveSandbox = {
      ...base,
      ephemeralAwsChecks: base.ephemeralAwsChecks.map((check) => ({
        ...check,
        passed: true,
        evidenceRef: check.evidenceRef || "sandbox-verified",
      })),
    };
    const result = evaluateGateG0(withLiveSandbox);
    expect(result.ephemeralAws.liveAwsSandboxVerified).toBe(true);
    expect(result.decision).toBe("approve_pilot_repo_creation");
    expect(result.soleAuthority).toBe("node-mongodb");
  });

  it("returns reject_keep_node_monolith when Go Lambda candidates fail pre-registered thresholds", () => {
    const base = buildCanonicalGateG0Input();
    const failingCompute = {
      ...base,
      computeCandidates: base.computeCandidates.map((candidate) =>
        candidate.id === "go-lambda-arm64" || candidate.id === "go-lambda-amd64"
          ? { ...candidate, p99LatencyMs: 950 }
          : candidate,
      ),
    };
    const result = evaluateGateG0(failingCompute);
    expect(result.computeComparison.recommendedCandidate).toBe("node-monolith");
    expect(result.decision).toBe("reject_keep_node_monolith");
  });

  it("fails closed when any required capability is omitted or duplicated", () => {
    const base = buildCanonicalGateG0Input();
    expect(() =>
      evaluateCapabilityDisposition(base.requiredCapabilityIds, base.capabilityEntries.slice(1)),
    ).toThrow(GateG0ValidationError);

    expect(() =>
      evaluateCapabilityDisposition(base.requiredCapabilityIds, [
        ...base.capabilityEntries,
        base.capabilityEntries[0],
      ]),
    ).toThrow(GateG0ValidationError);
  });

  it("fails closed when workload baseline has non-positive values or missing manifest hash", () => {
    const base = buildCanonicalGateG0Input();
    expect(() =>
      validateWorkloadBaseline({
        ...base.workloadBaseline,
        manifestSha256: "",
      }),
    ).toThrow(GateG0ValidationError);

    expect(() =>
      validateWorkloadBaseline({
        ...base.workloadBaseline,
        synchronous: { ...base.workloadBaseline.synchronous, requestsPerMonth: 0 },
      }),
    ).toThrow(GateG0ValidationError);
  });

  it("fails closed when Lambda package violates 50 MB ZIP limit, CGO_ENABLED=0, or bootstrap handler", () => {
    const base = buildCanonicalGateG0Input();
    expect(() =>
      evaluateComputeComparison(
        base.computeThresholds,
        base.computeCandidates.map((c) =>
          c.id === "go-lambda-arm64"
            ? { ...c, zipSizeMb: 55, cgoEnabled: true, handlerBinaryName: "main" }
            : c,
        ),
      ),
    ).toThrow(GateG0ValidationError);
  });

  it("fails closed when cost model has negative inputs or omits fixed WAF/security costs", () => {
    const base = buildCanonicalGateG0Input();
    expect(() =>
      evaluateCostModel(
        base.costRegion,
        base.costPricingDate,
        base.costScenarios.map((s, idx) => (idx === 0 ? { ...s, apiRequests: -1 } : s)),
        base.costRates,
      ),
    ).toThrow(GateG0ValidationError);

    expect(() =>
      evaluateCostModel(
        "",
        base.costPricingDate,
        base.costScenarios,
        base.costRates,
      ),
    ).toThrow(GateG0ValidationError);
  });

  it("fails closed when DDD ownership introduces a second active writer or non-shadow pilot authority", () => {
    const base = buildCanonicalGateG0Input();
    expect(() =>
      verifyDddOwnership(
        base.dddOwnership.map((entry, idx) =>
          idx === 0 ? { ...entry, activeWriters: ["node-mongodb", "aws-dynamodb"] } : entry,
        ),
      ),
    ).toThrow(GateG0ValidationError);

    expect(() =>
      verifyDddOwnership(
        base.dddOwnership.map((entry) =>
          entry.context === "cpo-epdk-read-projection"
            ? { ...entry, shadowOnly: false }
            : entry,
        ),
      ),
    ).toThrow(GateG0ValidationError);
  });

  it("fails closed when restore/rollback reconciliation hash mismatches or fencing is unproven", () => {
    const base = buildCanonicalGateG0Input();
    expect(() =>
      verifyRestoreRollbackDrill({
        ...base.restoreRollback,
        restoredHashSha256: "0000000000000000000000000000000000000000000000000000000000000000",
      }),
    ).toThrow(GateG0ValidationError);

    expect(() =>
      verifyRestoreRollbackDrill({
        ...base.restoreRollback,
        writerFencingProven: false,
      }),
    ).toThrow(GateG0ValidationError);

    expect(() =>
      verifyRestoreRollbackDrill({
        ...base.restoreRollback,
        restoredRecordCount: base.restoreRollback.sourceRecordCount - 1,
      }),
    ).toThrow(GateG0ValidationError);
  });

  it("fails closed when local ephemeral AWS contract checks fail", () => {
    const base = buildCanonicalGateG0Input();
    expect(() =>
      evaluateEphemeralAwsReadiness(
        base.ephemeralAwsChecks.map((check) =>
          check.scope === "local_contract" ? { ...check, passed: false } : check,
        ),
      ),
    ).toThrow(GateG0ValidationError);
  });

  it("executes the read-only EPDK pilot with integer minor-unit money, bounded pagination, and explicit 403 fail-closed handling", () => {
    const dataset = buildCanonicalEpdkPilotDataset();
    const ok = executeReadOnlyEpdkPilot({ cityCode: "34", limit: 2 }, dataset);
    expect(ok.status).toBe("ok");
    expect(ok.authorityMode).toBe("non_authoritative_shadow_read");
    expect(ok.stations.length).toBeLessThanOrEqual(2);
    expect(ok.stations.every((s) => s.cityCode === "34")).toBe(true);
    expect(ok.stations.every((s) => Number.isInteger(s.acTariffMinorUnits) && Number.isInteger(s.dcTariffMinorUnits))).toBe(true);

    const blocked = executeReadOnlyEpdkPilot(
      { cityCode: "34", limit: 2 },
      dataset,
      { simulatedUpstreamStatus: 403 },
    );
    expect(blocked.status).toBe("upstream_blocked_403");
    expect(blocked.stations).toEqual([]);
    expect(blocked.wafBypassAttempted).toBe(false);

    expect(() =>
      executeReadOnlyEpdkPilot({ cityCode: "34", limit: 500 }, dataset),
    ).toThrow(GateG0ValidationError);
  });
});
