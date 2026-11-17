import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CPO_ANOMALY_ENV_KEYS,
  DEFAULT_CPO_ANOMALY_THRESHOLDS,
  deriveSnapshotConfidence,
  evaluateCpoSnapshotAnomalies,
  historyEntryToCpoAnomalySnapshot,
  resolveCpoAnomalyThresholds,
  reviewResultToCpoAnomalySnapshot,
  type CpoPricingAnomalyLineInput,
  type CpoPricingAnomalySnapshotInput,
} from "../src/services/cpoAnomalyThresholds.js";
import {
  evaluateCpoSnapshotAnomalies as barrelEvaluateCpoSnapshotAnomalies,
  resolveCpoAnomalyThresholds as barrelResolveCpoAnomalyThresholds,
  type CpoHistoryEntry,
} from "../src/services/cpoPricingEngine/index.js";
import type { CpoPricingReviewResult } from "../src/services/cpoPricing/types.js";

function line(
  tariffCode: string,
  unitPriceTlPerKwh: number,
  connectorType: "ac" | "dc" | "other" = "ac",
): CpoPricingAnomalyLineInput {
  return {
    categoryName: connectorType === "dc" ? "DC Soket" : connectorType === "ac" ? "AC Soket" : "Diger",
    tariffCode,
    connectorLabel: tariffCode,
    connectorType,
    unitPriceTlPerKwh,
  };
}

function snapshot(
  cpoKey: string,
  snapshotId: string,
  fetchedAt: string,
  lines: CpoPricingAnomalyLineInput[],
  extra: Partial<CpoPricingAnomalySnapshotInput> = {},
): CpoPricingAnomalySnapshotInput {
  return {
    cpoKey,
    snapshotId,
    sourceType: "official",
    fetchedAt,
    lines,
    ...extra,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("cpoAnomalyThresholds", () => {
  it("resolves defaults, environment overrides, and explicit overrides with safe bounds", () => {
    expect(resolveCpoAnomalyThresholds({}, {})).toEqual(DEFAULT_CPO_ANOMALY_THRESHOLDS);

    vi.stubEnv(CPO_ANOMALY_ENV_KEYS.acDeltaPercentThreshold, "12.5");
    vi.stubEnv(CPO_ANOMALY_ENV_KEYS.dcDeltaPercentThreshold, "25");
    vi.stubEnv(CPO_ANOMALY_ENV_KEYS.minAbsoluteDeltaTlPerKwh, "0.75");
    vi.stubEnv(CPO_ANOMALY_ENV_KEYS.maxAbsoluteJumpTlPerKwh, "6");
    vi.stubEnv(CPO_ANOMALY_ENV_KEYS.minConfidenceFloor, "0.8");
    vi.stubEnv(CPO_ANOMALY_ENV_KEYS.historyWindowSize, "5");

    const fromEnv = resolveCpoAnomalyThresholds();
    expect(fromEnv).toEqual({
      acDeltaPercentThreshold: 12.5,
      dcDeltaPercentThreshold: 25,
      otherDeltaPercentThreshold: DEFAULT_CPO_ANOMALY_THRESHOLDS.otherDeltaPercentThreshold,
      minAbsoluteDeltaTlPerKwh: 0.75,
      maxAbsoluteJumpTlPerKwh: 6,
      minConfidenceFloor: 0.8,
      historyWindowSize: 5,
    });

    const withOverrides = resolveCpoAnomalyThresholds(
      {
        acDeltaPercentThreshold: 18,
        minConfidenceFloor: 1.4,
      },
      {
        [CPO_ANOMALY_ENV_KEYS.acDeltaPercentThreshold]: "invalid",
        [CPO_ANOMALY_ENV_KEYS.dcDeltaPercentThreshold]: "-5",
      },
    );
    expect(withOverrides.acDeltaPercentThreshold).toBe(18);
    expect(withOverrides.dcDeltaPercentThreshold).toBe(DEFAULT_CPO_ANOMALY_THRESHOLDS.dcDeltaPercentThreshold);
    expect(withOverrides.minConfidenceFloor).toBe(1);

    expect(barrelResolveCpoAnomalyThresholds).toBe(resolveCpoAnomalyThresholds);
    expect(barrelEvaluateCpoSnapshotAnomalies).toBe(evaluateCpoSnapshotAnomalies);
  });

  it("applies separate AC and DC percentage thresholds against historical snapshots", () => {
    const baseline = snapshot("zes", "snap-1", "2026-09-01T10:00:00.000Z", [
      line("AC-01", 10, "ac"),
      line("DC-01", 15, "dc"),
    ]);

    // +17% on AC (exceeds default 15%) vs +17% on DC (under default 20%)
    const currentAcSpike = snapshot("zes", "snap-2", "2026-09-02T10:00:00.000Z", [
      line("AC-01", 11.7, "ac"),
      line("DC-01", 17.55, "dc"),
    ]);

    const acResult = evaluateCpoSnapshotAnomalies({
      current: currentAcSpike,
      historicalSnapshots: [baseline],
    });
    expect(acResult.status).toBe("alert");
    expect(acResult.alertTriggered).toBe(true);
    expect(acResult.reviewRequired).toBe(false);
    expect(acResult.reasons.map((item) => item.code)).toEqual(["AC_PRICE_DELTA_EXCEEDED"]);
    expect(acResult.summary.maxAcDeltaPercent).toBe(17);
    expect(acResult.summary.maxDcDeltaPercent).toBe(17);

    // +22% on DC (exceeds default 20%)
    const currentDcSpike = snapshot("zes", "snap-3", "2026-09-02T10:00:00.000Z", [
      line("AC-01", 10.5, "ac"),
      line("DC-01", 18.3, "dc"),
    ]);
    const dcResult = evaluateCpoSnapshotAnomalies({
      current: currentDcSpike,
      historicalSnapshots: [baseline],
    });
    expect(dcResult.status).toBe("alert");
    expect(dcResult.reasons.map((item) => item.code)).toEqual(["DC_PRICE_DELTA_EXCEEDED"]);
  });

  it("enforces both the minimum absolute noise guard and maximum absolute jump guard", () => {
    const smallBaseBaseline = snapshot("trugo", "snap-1", "2026-09-01T10:00:00.000Z", [
      line("AC-LOW", 1.0, "ac"),
      line("DC-HIGH", 30.0, "dc"),
    ]);

    // Small-denominator +30% (+0.30 TL/kWh < 0.50 floor) is suppressed by noise guard
    // Large-denominator +18.33% (+5.50 TL/kWh >= 5.00 ceiling) fires ABSOLUTE_JUMP_EXCEEDED
    const evaluated = evaluateCpoSnapshotAnomalies({
      current: snapshot("trugo", "snap-2", "2026-09-02T10:00:00.000Z", [
        line("AC-LOW", 1.3, "ac"),
        line("DC-HIGH", 35.5, "dc"),
      ]),
      historicalSnapshots: [smallBaseBaseline],
    });

    expect(evaluated.status).toBe("alert");
    expect(evaluated.summary.guardedByMinAbsoluteCount).toBe(1);
    expect(evaluated.reasons.map((item) => item.code)).toEqual(["ABSOLUTE_JUMP_EXCEEDED"]);

    const acLineEval = evaluated.lineEvaluations.find((item) => item.tariffCode === "AC-LOW");
    expect(acLineEval?.guardedByMinAbsoluteDelta).toBe(true);
    expect(acLineEval?.exceedsPercentThreshold).toBe(false);

    // Disabling minAbsoluteDeltaTlPerKwh lets the 30% AC change alert
    const strictFloor = evaluateCpoSnapshotAnomalies({
      current: snapshot("trugo", "snap-2", "2026-09-02T10:00:00.000Z", [
        line("AC-LOW", 1.3, "ac"),
      ]),
      historicalSnapshots: [smallBaseBaseline],
      thresholdOverrides: { minAbsoluteDeltaTlPerKwh: 0 },
    });
    expect(strictFloor.reasons.map((item) => item.code)).toEqual(["AC_PRICE_DELTA_EXCEEDED"]);

    // Setting percentage and jump thresholds to 0 disables them cleanly without alerting unchanged lines
    const disabledGuards = evaluateCpoSnapshotAnomalies({
      current: snapshot("trugo", "snap-2", "2026-09-02T10:00:00.000Z", [
        line("AC-LOW", 1.0, "ac"),
      ]),
      historicalSnapshots: [smallBaseBaseline],
      thresholdOverrides: { acDeltaPercentThreshold: 0, maxAbsoluteJumpTlPerKwh: 0 },
    });
    expect(disabledGuards.status).toBe("ok");
  });

  it("flags low-confidence snapshots for review using explicit or derived confidence", () => {
    const baseline = snapshot("esarj", "snap-1", "2026-09-01T10:00:00.000Z", [line("AC-01", 10, "ac")]);

    const explicitLow = evaluateCpoSnapshotAnomalies({
      current: snapshot("esarj", "snap-2", "2026-09-02T10:00:00.000Z", [line("AC-01", 10.2, "ac")], {
        confidence: 0.62,
      }),
      historicalSnapshots: [baseline],
    });
    expect(explicitLow.status).toBe("review");
    expect(explicitLow.alertTriggered).toBe(false);
    expect(explicitLow.reviewRequired).toBe(true);
    expect(explicitLow.lowConfidenceReview).toBe(true);
    expect(explicitLow.confidenceSource).toBe("explicit");
    expect(explicitLow.reasons.map((item) => item.code)).toEqual(["LOW_CONFIDENCE"]);

    const derivedAggWithWarning = deriveSnapshotConfidence({
      sourceType: "aggregator",
      lines: [line("AC-01", 10, "ac")],
      warnings: ["aggregator_fallback_stale_cache"],
    });
    expect(derivedAggWithWarning).toEqual({ confidence: 0.65, source: "derived" });

    const combinedAlertAndReview = evaluateCpoSnapshotAnomalies({
      current: snapshot("esarj", "snap-3", "2026-09-02T10:00:00.000Z", [line("AC-01", 13, "ac")], {
        sourceType: "aggregator",
        warnings: ["aggregator_fallback_stale_cache"],
      }),
      historicalSnapshots: [baseline],
    });
    expect(combinedAlertAndReview.status).toBe("alert");
    expect(combinedAlertAndReview.alertTriggered).toBe(true);
    expect(combinedAlertAndReview.reviewRequired).toBe(true);
    expect(combinedAlertAndReview.lowConfidenceReview).toBe(true);
    expect(combinedAlertAndReview.reasons.map((item) => item.code)).toEqual([
      "AC_PRICE_DELTA_EXCEEDED",
      "LOW_CONFIDENCE",
    ]);

    const emptyCurrent = evaluateCpoSnapshotAnomalies({
      current: snapshot("esarj", "snap-4", "2026-09-02T10:00:00.000Z", []),
      historicalSnapshots: [baseline],
    });
    expect(emptyCurrent.status).toBe("review");
    expect(emptyCurrent.reasons.map((item) => item.code)).toEqual([
      "EMPTY_TARIFF_SNAPSHOT",
      "LOW_CONFIDENCE",
    ]);
  });

  it("compares deterministically against unordered multi-snapshot history and supports adapters", () => {
    const older = snapshot("solarsarj", "snap-1", "2026-09-01T10:00:00.000Z", [line("AC-01", 8.0, "ac")]);
    const middle = snapshot("solarsarj", "snap-2", "2026-09-02T10:00:00.000Z", [line("AC-01", 8.5, "ac")]);
    const latestPrev = snapshot("solarsarj", "snap-3", "2026-09-03T10:00:00.000Z", [line("AC-01", 9.0, "ac")]);
    const future = snapshot("solarsarj", "snap-99", "2026-09-10T10:00:00.000Z", [line("AC-01", 50.0, "ac")]);
    const otherCpo = snapshot("zes", "snap-zes", "2026-09-03T10:00:00.000Z", [line("AC-01", 1.0, "ac")]);
    const current = snapshot("solarsarj", "snap-4", "2026-09-04T10:00:00.000Z", [line("AC-01", 10.2, "ac")]);

    const evalA = evaluateCpoSnapshotAnomalies({
      current,
      historicalSnapshots: [older, future, latestPrev, otherCpo, current, middle],
    });
    const evalB = evaluateCpoSnapshotAnomalies({
      current,
      historicalSnapshots: [middle, older, latestPrev],
    });

    expect(evalA).toEqual(evalB);
    expect(evalA.baselineSnapshotId).toBe("snap-3");
    expect(evalA.historicalSnapshotCount).toBe(3);
    // Against latestPrev (9.0 -> 10.2 = +13.33% < 15%) => ok
    expect(evalA.status).toBe("ok");

    // Against historical median (8.5 -> 10.2 = +20% >= 15%) => alert!
    const medianEval = evaluateCpoSnapshotAnomalies({
      current,
      historicalSnapshots: [older, middle, latestPrev],
      baselineStrategy: "median",
    });
    expect(medianEval.status).toBe("alert");
    expect(medianEval.lineEvaluations[0]?.baselinePriceTlPerKwh).toBe(8.5);
    expect(medianEval.reasons.map((item) => item.code)).toEqual(["AC_PRICE_DELTA_EXCEEDED"]);

    const reviewResult: CpoPricingReviewResult = {
      cpoKey: "solarsarj",
      cpoName: "SolarSarj",
      sourceType: "official",
      pricingUrl: "https://solarsarj.org/fiyatlar",
      fetchedAt: "2026-09-04T10:00:00.000Z",
      sourceUpdatedAt: null,
      lines: [
        {
          categoryName: "AC Soket",
          tariffCode: "AC-01",
          connectorLabel: "AC-01",
          connectorType: "ac",
          unitPriceTlPerKwh: 10.2,
          powerKwMin: null,
          powerKwMax: null,
          currency: "TRY",
          unit: "TL/kWh",
        },
      ],
      policy: { clauses: {} },
      notes: [],
      warnings: [],
    };
    const historyEntry: CpoHistoryEntry = {
      reviewEvent: {
        id: "rev-1",
        cpoKey: "solarsarj",
        sourceType: "official",
        pricingUrl: "https://solarsarj.org/fiyatlar",
        fetchedAt: "2026-09-01T10:00:00.000Z",
        sourceUpdatedAt: null,
        pricingSnapshotId: "snap-h1",
        policySnapshotId: "pol-h1",
        notes: [],
        warnings: [],
        invariantViolations: [],
        createdAt: "2026-09-01T10:00:00.000Z",
      },
      pricingSnapshot: {
        id: "snap-h1",
        cpoKey: "solarsarj",
        sourceType: "official",
        pricingUrl: "https://solarsarj.org/fiyatlar",
        fingerprint: "abc",
        lineCount: 1,
        fetchedAt: "2026-09-01T10:00:00.000Z",
        sourceUpdatedAt: null,
        createdAt: "2026-09-01T10:00:00.000Z",
      },
      pricingLines: [
        {
          id: "line-1",
          cpoKey: "solarsarj",
          pricingSnapshotId: "snap-h1",
          productId: "prod-1",
          categoryName: "AC Soket",
          tariffCode: "AC-01",
          connectorLabel: "AC-01",
          connectorType: "ac",
          unitPriceTlPerKwh: 8.0,
          powerKwMin: null,
          powerKwMax: null,
          currency: "TRY",
          unit: "TL/kWh",
        },
      ],
      policySnapshot: {
        id: "pol-h1",
        cpoKey: "solarsarj",
        sourceType: "official",
        pricingUrl: "https://solarsarj.org/fiyatlar",
        fingerprint: "def",
        clauseCount: 0,
        fetchedAt: "2026-09-01T10:00:00.000Z",
        createdAt: "2026-09-01T10:00:00.000Z",
      },
      policyClauses: [],
    };

    const adapterEval = evaluateCpoSnapshotAnomalies({
      current: reviewResultToCpoAnomalySnapshot(reviewResult, { snapshotId: "live-1" }),
      historicalSnapshots: [historyEntryToCpoAnomalySnapshot(historyEntry)],
    });
    expect(adapterEval.status).toBe("alert");
    expect(adapterEval.reasons.map((item) => item.code)).toEqual(["AC_PRICE_DELTA_EXCEEDED"]);
  });
});
